/**
 * Phase 12 T7 — flags wiring in the dom_engine executor: kill switch, module
 * narrowing, per-module timeout, invalid-knob warnings surfaced in evidence.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXECUTORS } from '../executors.js';

function ctxFor(overrides = {}) {
	return {
		browser: { cdp: null },
		profile: { name: 'desktop' },
		open: async () => ({ page: { evaluate: async () => { throw new Error('no page'); }, close: async () => {} }, log: { mainResponse: { status: 200, headers: {} } } }),
		fetchImpl: null,
		deadline: Date.now() + 30_000,
		signal: null,
		save: () => {},
		model: { page: () => null },
		signedIn: false,
		isSignInPage: () => false,
		isLoginUrl: () => false,
		origin: 'https://x/',
		start: 'https://x/',
		signedInUrl: null,
		reauthenticate: () => {},
		domEngine: true,
		domCoverage: {},
		a11yProjectId: 'p1',
		a11yRunId: 'r1',
		saveArtifact: async () => null,
		env: {},
		...overrides
	};
}

test('T7 kill switch: QASE_DOM_ENABLED=false skips honestly, not silently', async () => {
	const ctx = ctxFor({ env: { QASE_DOM_ENABLED: 'false' } });
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.equal(result.tested, 0, 'no pages tested');
	assert.ok(result.notApplicable, 'marked not applicable');
	assert.ok(result.evidence.some(l => /QASE_DOM_ENABLED=false/.test(l)), `kill-switch reason: ${result.evidence.join(' | ')}`);
	assert.ok(result.evidence.some(l => /skipped, not silent/i.test(l)), 'explicitly not silent');
});

test('T7 module narrowing: QASE_DOM_MODULE_IDS=snapshot runs only the snapshot module', async () => {
	const raw = { url: 'https://x/p1', elementCount: 2, maxDepth: 2, elements: ['div|1|0|id,,|x|||2'], interactiveCount: 0, formCount: 0 };
	const events = [];
	let opened = 0;
	const ctx = ctxFor({
		env: { QASE_DOM_MODULE_IDS: 'snapshot' },
		open: async () => { opened++; return { page: { evaluate: async () => raw, close: async () => {} }, log: {} }; },
		saveArtifact: async () => null,
		domModuleEvent: (moduleId, state) => events.push({ moduleId, state })
	});
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.ok(!events.some(e => e.moduleId === 'css_layout'), 'css_layout never started');
	assert.ok(events.some(e => e.moduleId === 'snapshot' && e.state === 'completed'), 'snapshot completed');
	assert.ok(result.evidence.some(l => /css_layout will not run/.test(l)), `narrowing warning: ${result.evidence.join(' | ')}`);
});

test('T7 invalid knobs: warnings surface in evidence with the default applied', async () => {
	const ctx = ctxFor({ env: { QASE_DOM_TIMEOUT_MS: 'notanumber', QASE_DOM_ENABLED: 'maybe' } });
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.ok(result.evidence.some(l => /QASE_DOM_TIMEOUT_MS="notanumber"/.test(l)), `timeout warning: ${result.evidence.join(' | ')}`);
	assert.ok(result.evidence.some(l => /QASE_DOM_ENABLED="maybe"/.test(l)), `enabled warning: ${result.evidence.join(' | ')}`);
});

test('T7 per-module timeout: module exceeding the budget is skipped with a reason', async () => {
	const ctx = ctxFor({ env: { QASE_DOM_TIMEOUT_MS: '1000' } });
	const events = [];
	ctx.domCoverage = { modules: [
		{ id: 'slow', requires: [], run: async () => await new Promise(resolve => setTimeout(() => resolve({ status: 'completed' }), 2500)) }
	] };
	ctx.domModuleEvent = (moduleId, state, extra = {}) => events.push({ moduleId, state, reason: extra.reason });
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	const slow = events.find(e => e.moduleId === 'slow' && e.state === 'skipped');
	assert.ok(slow, 'slow module skipped');
	assert.ok(/exceeded the 1000ms/.test(slow.reason ?? ''), `timeout reason: ${slow.reason}`);
	assert.ok(result.evidence.some(l => /DOM Engine on .*partially-completed/.test(l)), `honest partial status: ${result.evidence.find(l => /DOM Engine on/.test(l))}`);
});

test('T7 fast modules are unaffected', async () => {
	const ctx = ctxFor({ env: { QASE_DOM_TIMEOUT_MS: '300000' } });
	const events = [];
	ctx.domCoverage = { modules: [
		{ id: 'fast', requires: [], run: async () => ({ status: 'completed', metrics: { ok: 1 } }) }
	] };
	ctx.domModuleEvent = (moduleId, state) => events.push({ moduleId, state });
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.ok(events.some(e => e.moduleId === 'fast' && e.state === 'completed'), 'fast module completed');
	assert.ok(result.evidence.some(l => /DOM Engine on .*completed/.test(l)), `completed status: ${result.evidence.find(l => /DOM Engine on/.test(l))}`);
});

test('T7 DOM artifact budget: QASE_DOM_MAX_ARTIFACTS caps dom-engine-* records independently of the shared cap', async () => {
	const ctx = ctxFor({ env: { QASE_DOM_MAX_ARTIFACTS: '1' } });
	const persisted = [];
	let used = 0;
	// Mirror the engine's saveArtifact contract: shared cap 120, DOM cap 1.
	const domCap = 1;
	ctx.saveArtifact = async (text, fileName) => {
		if (!/^dom-engine-/.test(fileName)) return 'other';
		if (used >= domCap) return null;
		used++;
		persisted.push(fileName);
		return `D${used}`;
	};
	ctx.domCoverage = { modules: [{ id: 'm1', requires: [], run: async () => ({ status: 'completed' }) }] };
	// Two page targets: the first audit record persists, the second hits the
	// DOM budget and degrades honestly (T6 evidence + partial status).
	const result = await EXECUTORS.dom_engine(ctx, { id: 's2', targets: ['https://x/p1', 'https://x/p2'] });
	assert.equal(persisted.length, 1, 'exactly one DOM record persisted — budget enforced');
	assert.ok(result.evidence.some(l => /could not be persisted/.test(l)), `budget hit surfaces in evidence: ${result.evidence.filter(l => /persisted/.test(l)).join(' | ')}`);
});
