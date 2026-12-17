'use strict';
/**
 * Phase 06 §11 browser tests — the rendered stacking-context walk on real
 * Chromium. Verifies: the walk collects contexts with documented reasons;
 * documentElement is the 'root' context; opacity/transform/z establish
 * contexts; paintOrderOf resolves rendered order (never raw z-index) on
 * live data; the stacking-context-conflict rule flags the fixture where a
 * dropdown is painted behind higher-z content; engine integration cites
 * paint order in overlap evidence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startLayoutFixtureServer } from './fixtures.js';
import { collectStackingContexts, paintOrderOf, ruleStackingContextConflict, stackingEvidenceNote } from './stacking.js';
import { applyLayoutRules } from './defects.js';
import { harvestLayout } from './properties.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const PORT = Number(process.env.QASE_LAYOUT_FIXTURE_PORT ?? 3318);

async function withPage(path, fn) {
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(`http://127.0.0.1:${PORT}${path}`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(150);
		return await fn(page);
	} finally {
		await browser.close();
	}
}

test('browser: walk collects the root context and documented establishing reasons', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/clean', async page => {
			const stack = await collectStackingContexts(page, { maxElements: 300 });
			assert.equal(stack.ok, true, `walk failed: ${stack.reason}`);
			assert.ok(stack.contexts.length >= 1, 'at least the root context');
			assert.equal(stack.contexts[0].contextId, 'root');
			assert.equal(stack.contexts[0].reason, 'document root');
			// Every context cites a reason; no node references cross the boundary.
			for (const ctx of stack.contexts) {
				assert.ok(typeof ctx.reason === 'string' && ctx.reason.length > 0, `context ${ctx.contextId} must cite a reason`);
				assert.ok(ctx.describes === null || typeof ctx.describes === 'object');
			}
			const note = stackingEvidenceNote(stack);
			assert.match(note, /stacking contexts/);
		});
	} finally {
		await server.close();
	}
});

test('browser: opacity and transform elements establish contexts (rendered, not assumed)', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/m/stacking-conflict', async page => {
			await page.evaluate(`(() => {
				const semi = document.createElement('div');
				semi.id = 'semi';
				semi.style.cssText = 'opacity:0.5;width:100px;height:40px;';
				const moved = document.createElement('div');
				moved.id = 'moved';
				moved.style.cssText = 'transform:translateX(10px);width:100px;height:40px;';
				document.body.append(semi, moved);
			})()`);
			const stack = await collectStackingContexts(page, { maxElements: 300 });
			assert.equal(stack.ok, true);
			const reasons = stack.contexts.map(c => c.reason);
			assert.ok(reasons.some(r => r.startsWith('opacity')), `an opacity context: ${reasons.join('|')}`);
			assert.ok(reasons.some(r => r.startsWith('transform')), `a transform context: ${reasons.join('|')}`);
		});
	} finally {
		await server.close();
	}
});

test('browser: conflict rule flags the dropdown painted behind z:3 content, with paint-order evidence', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/m/stacking-conflict', async page => {
			const stack = await collectStackingContexts(page, { maxElements: 300 });
			assert.equal(stack.ok, true);
			const findings = ruleStackingContextConflict(stack);
			assert.equal(findings.length, 1, `one conflict: ${JSON.stringify(findings.map(f => f.key))}`);
			const f = findings[0];
			assert.equal(f.rule, 'stacking-context-conflict');
			assert.match(f.actual, /painted BELOW/);
			assert.ok(f.key.includes('#dd'), `flags the dropdown: ${f.key}`);
			assert.ok(f.stacking.length > 20, 'cites rendered paint-order reasoning');
			assert.ok(f.evidence.paintOrder, 'evidence carries the paint-order basis');
		});
	} finally {
		await server.close();
	}
});

test('browser: overlap rule cites rendered paint order when the stack is supplied', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/overlap', async page => {
			const harvest = await harvestLayout(page, { maxElements: 100 });
			const stack = await collectStackingContexts(page, { maxElements: 300 });
			assert.equal(stack.ok, true);
			const findings = applyLayoutRules(harvest, null, { stacking: stack });
			const overlap = findings.filter(f => f.rule === 'overlapping-interactive');
			assert.equal(overlap.length, 1, 'overlap still detected');
			assert.match(overlap[0].stacking, /rendered paint order:/, `cites rendered order: ${overlap[0].stacking}`);
			assert.ok(overlap[0].evidence.paintOrder, 'evidence records the paint-order basis');
			// The old raw-z phrasing must be gone when the stack exists.
			assert.doesNotMatch(overlap[0].stacking, /z-index \d+ on top$/);
		});
	} finally {
		await server.close();
	}
});

test('browser: honest unavailable stack — closed page reports a reason, never fabricates', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/clean', async page => {
			const { chromium } = await import('playwright');
			const browser = await chromium.launch();
			const dead = await browser.newPage();
			await dead.goto('about:blank');
			await dead.close(); // detached
			const stack = await collectStackingContexts(dead, { maxElements: 100 });
			assert.equal(stack.ok, false);
			assert.ok(stack.reason, `honest reason: ${stack.reason}`);
			assert.deepEqual(stack.contexts, []);
			// Rules over an unavailable stack produce nothing, not guesses.
			assert.deepEqual(ruleStackingContextConflict(stack), []);
			const note = stackingEvidenceNote(stack);
			assert.match(note, /unavailable/);
			await browser.close();
			return true;
		});
	} finally {
		await server.close();
	}
});
