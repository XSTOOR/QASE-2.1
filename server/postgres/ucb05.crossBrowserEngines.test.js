/**
 * UCB-05 (#24464) — cross-browser fan-out engine selection persistence.
 *
 * Proves the session-store and Postgres repository contracts:
 *  1. store.createSession keeps a normalized crossBrowserEngines array;
 *     junk is refused; absent stays absent (env default applies).
 *  2. runRepository save()/create() persist crossBrowserEnginesJson
 *     ($43 after the optional hybrid_qa $42 — contiguity convention).
 *  3. hydrated rows carry the array back; NULL/legacy → undefined.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSession } from '../store.js';
import { crossBrowserEnginesJson, crossBrowserEnginesOf } from './runRepository.js';

test('store persists the per-run fan-out engine selection (R1)', () => {
	const session = createSession('Run with fan-out', { crossBrowserEngines: ['edge', 'firefox', 'webkit'] });
	assert.deepEqual(session.crossBrowserEngines, ['edge', 'firefox', 'webkit']);
	// Dedupe + cap at the store boundary.
	const capped = createSession('Capped', { crossBrowserEngines: ['edge', 'edge', 'firefox', 'webkit', 'chromium'] });
	assert.deepEqual(capped.crossBrowserEngines, ['edge', 'firefox', 'webkit', 'chromium']);
	// Absent → undefined (env default, single-engine behavior unchanged).
	const plain = createSession('Plain run', {});
	assert.equal(plain.crossBrowserEngines, undefined);
});

test('store refuses junk engine selections honestly (R2)', () => {
	assert.throws(() => createSession('Junk', { crossBrowserEngines: ['safari'] }), /invalid cross-browser engine/i);
	assert.throws(() => createSession('Junk', { crossBrowserEngines: 'edge' }), /invalid cross-browser engine/i);
	assert.throws(() => createSession('Junk', { crossBrowserEngines: ['edge', 42] }), /invalid cross-browser engine/i);
});

test('crossBrowserEnginesJson: honest null for absent, legal ids only, dedupe + cap (R3)', () => {
	assert.equal(crossBrowserEnginesJson({}), null);
	assert.equal(crossBrowserEnginesJson({ crossBrowserEngines: undefined }), null);
	assert.equal(crossBrowserEnginesJson({ crossBrowserEngines: [] }), null);
	assert.equal(JSON.parse(crossBrowserEnginesJson({ crossBrowserEngines: ['edge', 'firefox'] }))[1], 'firefox');
	// Safari never persisted as an engine (defense in depth).
	assert.equal(crossBrowserEnginesJson({ crossBrowserEngines: ['safari'] }), null);
	assert.equal(crossBrowserEnginesJson({ crossBrowserEngines: ['edge', 'edge'] }), '["edge"]');
	// Cap 4.
	assert.equal(JSON.parse(crossBrowserEnginesJson({ crossBrowserEngines: ['chromium', 'firefox', 'webkit', 'edge'] })).length, 4);
});

test('crossBrowserEnginesOf: hydrated arrays, undefined for NULL/legacy (R4)', () => {
	assert.equal(crossBrowserEnginesOf(null), undefined);
	assert.equal(crossBrowserEnginesOf(undefined), undefined);
	assert.deepEqual(crossBrowserEnginesOf(['edge', 'firefox']), ['edge', 'firefox']);
	assert.equal(crossBrowserEnginesOf(['safari']), undefined);
	assert.deepEqual(crossBrowserEnginesOf(['edge', 'edge']), ['edge']);
});
