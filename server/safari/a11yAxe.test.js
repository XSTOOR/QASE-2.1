/**
 * Phase 07 · ticket #23885 tests — axe-core integration + tree capability.
 * HONESTY: labeled fake facades. No Safari behavior claimed; live validation
 * deferred (Phase 02 environment unavailable). The fake axe bundle is a tiny
 * stand-in — the REAL bundle path (node_modules/axe-core) is asserted to
 * exist on disk, proving the loader is wired to the local install.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import {
	runSafariAxeScan,
	resolveAxeTags,
	validateAxeTags,
	AXE_SCRIPT_PATH
} from './a11yAxe.js';
import { assessTreeCapability, treeCapabilityDeclaration, SAFARI_TREE_CAPABILITY } from './a11yTreeCapability.js';

// The REAL local bundle must exist (never a CDN).
test('AXE-001: loader points at the local axe-core install (#23885)', async () => {
	await assert.doesNotReject(access(AXE_SCRIPT_PATH));
	assert.ok(AXE_SCRIPT_PATH.includes('node_modules'));
	assert.ok(!AXE_SCRIPT_PATH.startsWith('http'));
});

// ---------- labeled fake facade ----------

function fakeAxeFacade({ axeResult, injectFails, runFails, runTimesOut } = {}) {
	const calls = [];
	return {
		calls,
		addScriptTag: async ({ content } = {}) => {
			calls.push({ op: 'addScriptTag', bytes: String(content ?? '').length });
			if (injectFails) return { ok: false, status: 'capability_unsupported', reason: injectFails };
			return undefined; // real facade returns undefined on success
		},
		evaluate: async (script) => {
			calls.push({ op: 'evaluate', script: String(script).slice(0, 80) });
			const s = String(script);
			if (runTimesOut) await new Promise(r => setTimeout(r, 400));
			if (s.includes('window.axe.run')) {
				if (runFails) return { ok: false, status: 'capability_unsupported', reason: runFails };
				return axeResult ?? null;
			}
			if (s.includes('window.axe')) return true; // cleanup script
			return { ok: true };
		}
	};
}

const sampleAxeResult = {
	testEngine: { version: '4.14.1' },
	url: 'https://example.test/page',
	violations: [{
		id: 'image-alt', impact: 'critical', help: 'Images must have alternate text',
		description: 'Ensures <img> elements have alternate text or a role of none/presentation.',
		helpUrl: 'https://deque.com/axe/image-alt',
		tags: ['cat.text-alternatives', 'wcag2a', 'wcag111'],
		nodes: [{
			html: '<img src="photo.jpg">',
			target: ['img'],
			failureSummary: 'Fix any of the following: element does not have an alt attribute'
		}]
	}],
	incomplete: [{
		id: 'color-contrast', impact: 'serious', help: 'Elements must meet contrast',
		tags: ['cat.color', 'wcag2aa', 'wcag143'],
		nodes: [{ html: '<div>text</div>', target: ['div'], failureSummary: 'incomplete' }]
	}],
	passes: [{ id: 'region', nodes: [] }]
};

// ---------- AXE scenarios ----------

test('AXE-001: full run normalizes violations and incomplete via the SHARED Chrome normalizer (#23885)', async () => {
	const facade = fakeAxeFacade({ axeResult: sampleAxeResult });
	const result = await runSafariAxeScan(facade, { pageUrl: 'https://example.test/page' });
	assert.equal(result.check, 'axe');
	assert.equal(result.status, 'completed');
	assert.equal(result.counts.violations, 1);
	assert.equal(result.counts.incomplete, 1);
	assert.ok(result.findings.some(f => f.rule === 'axe.image-alt'));
	const finding = result.findings.find(f => f.rule === 'axe.image-alt');
	assert.equal(finding.classification, 'potential_violation');
	assert.equal(finding.severity, 'critical');
	assert.deepEqual(finding.data.sources, ['axe']);
	assert.ok(finding.data.selectors.includes('img'));
	// bundle injected through the facade with real content
	assert.ok(facade.calls.some(c => c.op === 'addScriptTag' && c.bytes > 100000), 'real bundle content injected');
});

test('AXE-002: unknown tag set → honest failed check, zero rules never run (#23885)', async () => {
	const facade = fakeAxeFacade({ axeResult: sampleAxeResult });
	const result = await runSafariAxeScan(facade, { tags: 'wcag9z,typo-tag' });
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /unknown tags/);
	assert.deepEqual(result.findings, []);
});

test('AXE-001: injection failure → partially-completed, never silent (#23885)', async () => {
	const facade = fakeAxeFacade({ injectFails: 'Execute Script rejected the bundle' });
	const result = await runSafariAxeScan(facade, {});
	assert.equal(result.status, 'partially-completed');
	assert.match(result.reason, /injection failed/);
	assert.deepEqual(result.findings, []);
});

test('AXE-001: axe.run capability failure → partially-completed with reason (#23885)', async () => {
	const facade = fakeAxeFacade({ runFails: 'page not ready' });
	const result = await runSafariAxeScan(facade, {});
	assert.equal(result.status, 'partially-completed');
	assert.match(result.reason, /could not execute/);
});

test('AXE-001: timeout → partially-completed, marked timed out (#23885)', async () => {
	const facade = fakeAxeFacade({ runTimesOut: true });
	const result = await runSafariAxeScan(facade, {}, { timeoutMs: 50 } && { ...{} });
	// call with a tiny timeout via opts
	const result2 = await runSafariAxeScan(facade, { timeoutMs: 50 });
	assert.equal(result2.status, 'partially-completed');
	assert.match(result2.reason, /timeout/i);
});

test('AXE-001: no result object → failed, never fabricated (#23885)', async () => {
	const facade = fakeAxeFacade({ axeResult: 'not-an-object' });
	const result = await runSafariAxeScan(facade, {});
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /no result object/);
});

test('AXE-001: missing facade → failed before any injection (#23885)', async () => {
	const result = await runSafariAxeScan(null, {});
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /facade unavailable/i);
});

test('AXE-002: cleanup removes the injected window.axe global (#23885)', async () => {
	const facade = fakeAxeFacade({ axeResult: sampleAxeResult });
	await runSafariAxeScan(facade, {});
	const cleanup = facade.calls.filter(c => c.op === 'evaluate' && c.script.includes('delete window.axe'));
	assert.ok(cleanup.length >= 1, 'cleanup script dispatched');
});

// ---------- TREE scenarios ----------

test('TREE-001: Safari tree inspection honestly not_supported (#23885)', () => {
	const cap = assessTreeCapability({});
	assert.equal(cap.support, 'not_supported');
	assert.match(cap.reason, /no accessibility-tree API/i);
	assert.ok(Array.isArray(cap.fallbackLimitations));
	assert.ok(cap.fallbackLimitations.length >= 3);
});

test('TREE-001: capability verdict is protocol-derived — null driver does not change it (#23885)', () => {
	assert.equal(assessTreeCapability({ driver: null }).support, 'not_supported');
	assert.deepEqual(assessTreeCapability({ driver: {} }), assessTreeCapability({ driver: null }));
});

test('TREE-001: declaration never claims tree inspection from DOM analysis (#23885)', () => {
	const decl = treeCapabilityDeclaration();
	assert.match(decl.declaration, /NOT accessibility-tree inspections/i);
	assert.match(decl.declaration, /no tree inspection is claimed/i);
	assert.equal(Object.isFrozen(SAFARI_TREE_CAPABILITY), true);
});

// ---------- shared tag surface re-exports ----------

test('AXE-001: tag validation reuses the Chrome registry rules (#23885)', () => {
	assert.equal(resolveAxeTags(''), 'wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa');
	assert.equal(validateAxeTags('wcag2a,wcag22aa').valid, true);
	assert.equal(validateAxeTags('nope').valid, false);
});
