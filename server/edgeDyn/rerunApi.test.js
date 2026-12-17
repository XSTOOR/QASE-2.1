'use strict';
/**
 * PHASE 09 #24369 — unit coverage for the Edge Dynamic DOM rerun surface:
 * bounded validation (passing tests refused, unknown finding 404, retry
 * cap), rerunOf linkage (original cycle preserved, rerunCount increment),
 * and honest error paths. Mirrors issueStatusApi.test.js conventions;
 * the real-browser execution path is covered by the route's live contract
 * (createQaBrowser + runEdgeDynSuite, exercised in the P6 browser suite).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeEdgeDynRerunRequest, recordEdgeDynRerunCycle } from './rerunApi.js';

const makeSession = ({ routeStatus = 'completed', findings = [{ fingerprint: 'fp-1', severity: 'high' }], falsePositiveRisk = false, rerunCount = 0 } = {}) => ({
	id: 'sess-1',
	domIntelPhaseReports: {
		edgeDynamic: [{
			dynamicVersion: 'edge-dyn-1.0.0',
			subcategories: [{
				subcategoryId: 'css-transitions',
				routes: [
					{ path: '/accordion', status: routeStatus, falsePositiveRisk, rerunCount, cycleReport: { findings } },
					{ path: '/move', status: 'completed', cycleReport: { findings: [] } }
				]
			}]
		}]
	}
});

test('finding rerun resolves the finding → subcategory + route + fingerprint', () => {
	const session = makeSession();
	const result = normalizeEdgeDynRerunRequest({ findingId: 'edyn-fp-1' }, session);
	assert.equal(result.valid, true);
	assert.equal(result.mode, 'finding');
	assert.equal(result.subcategoryId, 'css-transitions');
	assert.equal(result.routePath, '/accordion');
	assert.equal(result.fingerprint, 'fp-1');
});

test('passing route with a stale findingId → 404 (never force-rerun a clean route)', () => {
	// A clean route has no findings, so a findingId can never resolve to it —
	// the bounded-retry guarantee for finding reruns is structural.
	const session = makeSession({ findings: [], routeStatus: 'completed', falsePositiveRisk: false });
	const result = normalizeEdgeDynRerunRequest({ findingId: 'edyn-fp-1' }, session);
	assert.equal(result.valid, false);
	assert.equal(result.status, 404);
	assert.match(result.error, /No such Edge Dynamic DOM finding/);
});

test('falsePositiveRisk route with findings IS rerunnable (flagged, not passed)', () => {
	const session = makeSession({ falsePositiveRisk: true });
	const result = normalizeEdgeDynRerunRequest({ findingId: 'edyn-fp-1' }, session);
	assert.equal(result.valid, true);
});

test('failed route with findings → rerunnable', () => {
	const session = makeSession({ routeStatus: 'failed' });
	const result = normalizeEdgeDynRerunRequest({ findingId: 'edyn-fp-1' }, session);
	assert.equal(result.valid, true);
});

test('unknown finding → 404 honest reason', () => {
	const session = makeSession();
	const result = normalizeEdgeDynRerunRequest({ findingId: 'edyn-nope' }, session);
	assert.equal(result.valid, false);
	assert.equal(result.status, 404);
	assert.match(result.error, /No such Edge Dynamic DOM finding/);
});

test('session without edgeDynamic cycles → 404 honest reason', () => {
	const result = normalizeEdgeDynRerunRequest({ findingId: 'edyn-fp-1' }, { id: 's', domIntelPhaseReports: {} });
	assert.equal(result.valid, false);
	assert.equal(result.status, 404);
});

test('garbage body → 422', () => {
	const result = normalizeEdgeDynRerunRequest(null, makeSession());
	assert.equal(result.valid, false);
	assert.equal(result.status, 422);
});

test('subcategory rerun: all-passing → refused 409 (bounded honest retry)', () => {
	const session = makeSession({ findings: [], falsePositiveRisk: false });
	const result = normalizeEdgeDynRerunRequest({ subcategoryId: 'css-transitions' }, session);
	assert.equal(result.valid, false);
	assert.equal(result.status, 409);
	assert.match(result.error, /Every route of that subcategory passed/);
});

test('subcategory rerun: one non-passing route → valid, route set from the subcategory mapping', () => {
	const session = makeSession();
	const result = normalizeEdgeDynRerunRequest({ subcategoryId: 'css-transitions' }, session);
	assert.equal(result.valid, true);
	assert.equal(result.mode, 'subcategory');
	assert.ok(Array.isArray(result.routePaths) && result.routePaths.length >= 2);
});

test('unknown subcategory → 422 listing the contract', () => {
	const result = normalizeEdgeDynRerunRequest({ subcategoryId: 'not-a-sub' }, makeSession());
	assert.equal(result.valid, false);
	assert.equal(result.status, 422);
});

test('not-supported subcategory (responsive-layout) → 422 with the honest note', () => {
	const result = normalizeEdgeDynRerunRequest({ subcategoryId: 'responsive-layout' }, makeSession());
	assert.equal(result.valid, false);
	assert.equal(result.status, 422);
	assert.match(result.error, /no live monitor|No dedicated viewport/i);
});

test('rerunCount surfaces from the original route (retry-cap input)', () => {
	const session = makeSession({ rerunCount: 3 });
	const result = normalizeEdgeDynRerunRequest({ findingId: 'edyn-fp-1' }, session);
	assert.equal(result.valid, true);
	assert.equal(result.rerunCount, 3);
});

test('recordEdgeDynRerunCycle appends a NEW cycle with rerunOf and preserves the original (findings untouched)', () => {
	const session = makeSession();
	const before = JSON.parse(JSON.stringify(session.domIntelPhaseReports.edgeDynamic));
	const cycle = recordEdgeDynRerunCycle(session, {
		mode: 'finding', subcategoryId: 'css-transitions', routePath: '/accordion', fingerprint: 'fp-1'
	}, { dynamicVersion: 'edge-dyn-1.0.0', status: 'completed', subcategories: [], summary: { findings: 0 } });
	assert.ok(cycle.rerunId);
	assert.equal(cycle.rerunOf.mode, 'finding');
	assert.equal(cycle.rerunOf.routePath, '/accordion');
	assert.equal(cycle.rerunOf.fingerprint, 'fp-1');
	// Appended, not replaced.
	assert.equal(session.domIntelPhaseReports.edgeDynamic.length, 2);
	// The original cycle's findings/status stay byte-identical; the ONLY
	// legitimate change is the route's rerunCount counter.
	const originalRoute = session.domIntelPhaseReports.edgeDynamic[0].subcategories[0].routes[0];
	const expected = JSON.parse(JSON.stringify(before[0]));
	expected.subcategories[0].routes[0].rerunCount = 1;
	assert.deepEqual(session.domIntelPhaseReports.edgeDynamic[0], expected);
	assert.equal(originalRoute.cycleReport.findings.length, 1);
});

test('recordEdgeDynRerunCycle increments the ORIGINAL route rerunCount (not other reruns)', () => {
	const session = makeSession();
	// First rerun.
	recordEdgeDynRerunCycle(session, { mode: 'finding', subcategoryId: 'css-transitions', routePath: '/accordion', fingerprint: 'fp-1' }, { status: 'completed' });
	// Second rerun.
	recordEdgeDynRerunCycle(session, { mode: 'finding', subcategoryId: 'css-transitions', routePath: '/accordion', fingerprint: 'fp-1' }, { status: 'completed' });
	const originalRoute = session.domIntelPhaseReports.edgeDynamic[0].subcategories[0].routes[0];
	assert.equal(originalRoute.rerunCount, 2);
	assert.equal(session.domIntelPhaseReports.edgeDynamic.length, 3);
	// Untouched sibling route never gains a counter.
	assert.equal(session.domIntelPhaseReports.edgeDynamic[0].subcategories[0].routes[1].rerunCount, undefined);
});

test('recordEdgeDynRerunCycle guards a null session', () => {
	assert.equal(recordEdgeDynRerunCycle(null, { mode: 'subcategory', subcategoryId: 'css-transitions' }, {}), null);
});
