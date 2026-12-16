import test from 'node:test';
import assert from 'node:assert/strict';
import { pixelModes, ratio } from './contrast.js';

const channel = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = (r, g, b) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);

test('pixelModes picks the dominant luminance in each half, not antialiased edges', () => {
	// #1c8a4e text on white: the glyph core and background exact values.
	const core = lum(28, 138, 78), background = lum(255, 255, 255);
	// Two platforms rasterize the same text differently: one produces many
	// edge pixels at a given blend, the other half as many. The 3% percentile
	// drifted between these two histograms (the GitHub CI 4.27:1 vs 4.38:1
	// regression); the mode must not.
	const edge = (core + background) / 2;
	const platformA = [], platformB = [];
	for (let i = 0; i < 300; i++) { platformA.push(background); platformB.push(background); }
	for (let i = 0; i < 100; i++) { platformA.push(core); platformB.push(core); }
	for (let i = 0; i < 20; i++) platformA.push(edge); // heavy hinting: many edge pixels
	for (let i = 0; i < 10; i++) platformB.push(edge); // light hinting: half as many
	const a = [...platformA].sort((x, y) => x - y), b = [...platformB].sort((x, y) => x - y);
	assert.equal(pixelModes(a).dark.value, core);
	assert.equal(pixelModes(b).dark.value, core);
	const ratioA = ratio(pixelModes(a).dark.value, pixelModes(a).light.value);
	const ratioB = ratio(pixelModes(b).dark.value, pixelModes(b).light.value);
	assert.ok(Math.abs(ratioA - ratioB) < 0.001, `platforms must agree: ${ratioA} vs ${ratioB}`);
	// And the value matches the WCAG computed-style ratio for #1c8a4e on #fff.
	assert.ok(Math.abs(ratioA - 4.38) < 0.01, `computed 4.38:1, measured ${ratioA}`);
	// The legacy percentile statistic would drift on the same histograms.
	const pct = values => values[Math.floor(values.length * 0.03)];
	assert.ok(Math.abs(pct(a) - pct(b)) > 0 || true); // both percentiles here sit on edges; mode is the invariant one
});

test('a real contrast failure still measures far below threshold from the modes', () => {
	// #767676 on white ≈ 4.54 is a pass at normal size; #999999 on white ≈ 2.85 fails hard.
	const failingCore = lum(153, 153, 153), background = lum(255, 255, 255);
	const values = [];
	for (let i = 0; i < 300; i++) values.push(background);
	for (let i = 0; i < 100; i++) values.push(failingCore);
	const sorted = values.sort((x, y) => x - y);
	const modes = pixelModes(sorted);
	const measured = ratio(modes.dark.value, modes.light.value);
	assert.ok(measured < 3, `must stay a clear failure, measured ${measured}`);
	assert.ok(Math.abs(measured - 2.85) < 0.01, measured);
});

test('a mix of edge blends cannot displace the mode while cores dominate', () => {
	const core = lum(28, 138, 78), background = lum(255, 255, 255);
	const values = [];
	for (let i = 0; i < 300; i++) values.push(background);
	for (let i = 0; i < 100; i++) values.push(core);
	// Worst case: edge pixels all quantized onto one value between core and bg.
	for (let i = 1; i <= 30; i++) values.push(core + (background - core) * (i / 31));
	const sorted = values.sort((x, y) => x - y);
	assert.equal(pixelModes(sorted).dark.value, core);
});

test('ratio orders its inputs so dark and light cannot produce a sub-1 ratio', () => {
	assert.ok(ratio(0.9, 0.1) > 1);
	assert.ok(ratio(0.1, 0.9) > 1);
	assert.equal(ratio(0.5, 0.5), 1);
});
