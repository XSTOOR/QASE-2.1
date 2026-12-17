'use strict';
/**
 * Phase 06 §6.5 unit tests — sticky-obstruction rule over probe records
 * (pure functions; browser tests cover the live probe on real Chromium).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ruleStickyObstruction, DEFAULT_SCROLL_OFFSETS } from './sticky.js';

const el = (over = {}) => ({ tag: over.tag ?? 'button', id: over.id ?? 'btn', classes: over.classes ?? [], role: over.role ?? '' });
const band = (over = {}) => ({ tag: 'nav', id: over.id ?? 'topnav', classes: over.classes ?? [], role: over.role ?? '' });

const rec = over => ({
	element: over.element ?? el({ id: 'btn' }),
	band: over.band ?? band(),
	bandPosition: over.bandPosition ?? 'sticky',
	bandRect: over.bandRect ?? { x: 0, y: 0, width: 1280, height: 60 },
	elementRect: over.elementRect ?? { x: 40, y: 30, width: 100, height: 40 },
	blockedBy: over.blockedBy ?? 'band',
	hitDescribed: over.hitDescribed ?? null,
	scrollOffset: over.scrollOffset ?? 0,
});

test('blocked at every probed offset → Verified Layout Defect', () => {
	const probe = { ok: true, records: [
		rec({ scrollOffset: 0 }),
		rec({ scrollOffset: 400 }),
		rec({ scrollOffset: 1200 }),
	] };
	const findings = ruleStickyObstruction(probe);
	assert.equal(findings.length, 1);
	assert.equal(findings[0].rule, 'sticky-obstruction');
	assert.equal(findings[0].class, 'Verified Layout Defect');
	assert.equal(findings[0].evidence.hitTest, true);
	assert.equal(findings[0].evidence.scrollProbe, true);
	assert.deepEqual(findings[0].scrollOffsets, [0, 400, 1200]);
	assert.match(findings[0].actual, /sits under the sticky element nav#topnav/);
});

test('blocked at only SOME offsets → Potential (Requires Verification), honest', () => {
	const probe = { ok: true, records: [
		rec({ scrollOffset: 0 }),
		rec({ scrollOffset: 400, blockedBy: 'other-element' }),
	] };
	const findings = ruleStickyObstruction(probe);
	assert.equal(findings.length, 1);
	assert.equal(findings[0].class, 'Potential Layout Defect');
	assert.match(findings[0].actual, /position-dependent/);
});

test('probe unavailable → no findings, never fabricated', () => {
	assert.deepEqual(ruleStickyObstruction({ ok: false, reason: 'detached' }), []);
	assert.deepEqual(ruleStickyObstruction(null), []);
});

test('blocked-by-other (not the band) is not a sticky obstruction', () => {
	const probe = { ok: true, records: [rec({ blockedBy: 'other-element' })] };
	assert.deepEqual(ruleStickyObstruction(probe), []);
});

test('distinct elements produce distinct findings, keyed per pair', () => {
	const probe = { ok: true, records: [
		rec({ element: el({ id: 'btn' }), scrollOffset: 0 }),
		rec({ element: el({ id: 'field' }), scrollOffset: 0 }),
	] };
	const findings = ruleStickyObstruction(probe);
	assert.equal(findings.length, 2);
	assert.ok(findings.some(f => f.key.includes('#btn')));
	assert.ok(findings.some(f => f.key.includes('#field')));
});

test('DEFAULT_SCROLL_OFFSETS are sensible scroll probe positions', () => {
	assert.deepEqual([...DEFAULT_SCROLL_OFFSETS], [0, 400, 1200]);
});
