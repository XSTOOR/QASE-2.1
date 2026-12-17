'use strict';
/**
 * Phase 06.3 — configurable viewport profiles unit tests.
 *
 * Covers profile resolution priority (caller > env > defaults), validation
 * bounds, honest skipping of invalid entries, and the unchanged default
 * behavior with no override.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { NAMED_PROFILES, DEFAULT_LAYOUT_VIEWPORTS, validateViewport, parseViewportsConfig, resolveViewports } from './viewports.js';

const noopEnv = () => ({});

test('named profiles include laptop and all four standard sizes', () => {
	assert.deepEqual(Object.keys(NAMED_PROFILES).sort(), ['desktop', 'laptop', 'mobile', 'tablet']);
	assert.equal(NAMED_PROFILES.laptop.width, 1440);
	assert.equal(NAMED_PROFILES.laptop.height, 900);
});

test('defaults are the original Phase 5 three profiles, unchanged', () => {
	assert.equal(DEFAULT_LAYOUT_VIEWPORTS.length, 3);
	assert.deepEqual(
		DEFAULT_LAYOUT_VIEWPORTS.map(v => ({ name: v.name, width: v.width, height: v.height })),
		[{ name: 'desktop', width: 1280, height: 800 }, { name: 'tablet', width: 768, height: 1024 }, { name: 'mobile', width: 375, height: 667 }],
	);
});

test('resolveViewports with no override returns the defaults with no notes', () => {
	const out = resolveViewports({ env: noopEnv() });
	assert.deepEqual(out.viewports, [...DEFAULT_LAYOUT_VIEWPORTS]);
	assert.deepEqual(out.notes, []);
});

test('caller viewports win over env and defaults', () => {
	const out = resolveViewports({ viewports: [{ name: 'custom', width: 1920, height: 1080 }], env: { QASE_LAYOUT_VIEWPORTS: 'mobile' } });
	assert.equal(out.viewports.length, 1);
	assert.equal(out.viewports[0].name, 'custom');
	assert.equal(out.viewports[0].width, 1920);
});

test('env named-profile form parses (comma-separated names)', () => {
	const out = resolveViewports({ env: { QASE_LAYOUT_VIEWPORTS: 'desktop,laptop,mobile' } });
	assert.equal(out.viewports.length, 3);
	assert.deepEqual(out.viewports.map(v => v.name), ['desktop', 'laptop', 'mobile']);
	assert.equal(out.viewports[1].width, 1440);
});

test('env JSON form parses custom profiles with deviceScaleFactor', () => {
	const out = resolveViewports({ env: { QASE_LAYOUT_VIEWPORTS: '[{"name":"xs","width":320,"height":568,"deviceScaleFactor":3}]' } });
	assert.equal(out.viewports.length, 1);
	assert.equal(out.viewports[0].name, 'xs');
	assert.equal(out.viewports[0].deviceScaleFactor, 3);
});

test('env JSON form accepts profile-name strings inside the array', () => {
	const out = parseViewportsConfig('["laptop","mobile"]');
	assert.equal(out.viewports.length, 2);
	assert.equal(out.viewports[0].name, 'laptop');
});

test('invalid entries are skipped with honest notes, valid ones kept', () => {
	const out = parseViewportsConfig('[{"name":"ok","width":800,"height":600},{"width":100,"height":600},{"width":900,"height":600,"deviceScaleFactor":9}]');
	assert.equal(out.viewports.length, 1);
	assert.equal(out.viewports[0].name, 'ok');
	assert.equal(out.notes.length, 2);
	assert.match(out.notes[0], /width/);
	assert.match(out.notes[1], /deviceScaleFactor/);
});

test('garbage env config falls back to defaults with honest notes', () => {
	// 'not json at all [' has no JSON syntax prefix → name form → unknown
	// profile → honest skip note + defaults. Both forms must degrade the
	// same way: never a crash, never fabricated viewports.
	const out = resolveViewports({ env: { QASE_LAYOUT_VIEWPORTS: 'not json at all [' } });
	assert.equal(out.viewports.length, 3);
	assert.equal(out.viewports[0].name, 'desktop');
	assert.ok(out.notes.length >= 2, 'notes surface the unknown entry and the fallback');
	assert.match(out.notes.join(' '), /default profiles used/);
});

test('malformed JSON array config falls back to defaults with a parse note', () => {
	const out = resolveViewports({ env: { QASE_LAYOUT_VIEWPORTS: '[{"width":' } });
	assert.equal(out.viewports.length, 3);
	assert.match(out.notes.join(' '), /not valid JSON/);
	assert.match(out.notes.join(' '), /default profiles used/);
});

test('all-invalid JSON entries also fall back to defaults', () => {
	const out = resolveViewports({ env: { QASE_LAYOUT_VIEWPORTS: '[{"width":0,"height":0}]' } });
	assert.equal(out.viewports.length, 3);
	assert.match(out.notes.join(' '), /default profiles used/);
});

test('unknown profile names are skipped honestly in the name form', () => {
	const out = parseViewportsConfig('desktop, fridge, mobile');
	assert.equal(out.viewports.length, 2);
	assert.match(out.notes[0], /fridge/);
});

test('validateViewport bounds: dimension under 200 rejected', () => {
	assert.ok(validateViewport({ width: 199, height: 600 }).error);
	assert.ok(validateViewport({ width: 600, height: 199 }).error);
});

test('validateViewport bounds: dimension over 4000 rejected', () => {
	assert.ok(validateViewport({ width: 4001, height: 600 }).error);
});

test('validateViewport bounds: non-integer dimensions rejected', () => {
	assert.ok(validateViewport({ width: 800.5, height: 600 }).error);
	assert.ok(validateViewport({ width: 'wide', height: 600 }).error);
});

test('validateViewport bounds: deviceScaleFactor outside 1–4 rejected', () => {
	assert.ok(validateViewport({ width: 800, height: 600, deviceScaleFactor: 0.5 }).error);
	assert.ok(validateViewport({ width: 800, height: 600, deviceScaleFactor: 5 }).error);
	assert.ok(!validateViewport({ width: 800, height: 600, deviceScaleFactor: 2 }).error);
});

test('validateViewport assigns a generated name when missing', () => {
	const out = validateViewport({ width: 1024, height: 768 });
	assert.equal(out.viewport.name, '1024x768');
});

test('validateViewport rejects non-object entries', () => {
	assert.ok(validateViewport(null).error);
	assert.ok(validateViewport('desktop').error);
	assert.ok(validateViewport([800, 600]).error);
});

test('empty viewport configuration is honest (empty list, note present)', () => {
	const out = parseViewportsConfig('   ');
	assert.equal(out.viewports.length, 0);
	assert.equal(out.notes.length, 1);
});
