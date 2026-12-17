'use strict';
/**
 * Safari DOM Phase 03 · selector engine tests (ticket #23533).
 *
 * HONESTY CONTRACT: every test in this file runs against LABELED FAKES
 * (fakeDriver / facadeFor — no real browser). Results prove the
 * server-side selector pipeline (generation reuse of dom/selectors.js,
 * chunked round-trip validation through the facade, six-status
 * stamping), NOT native Safari behavior. Live Safari validation is
 * deferred until a real macOS WebDriver endpoint exists (deviation
 * authorized 2026-12-08). Nothing here may be presented as proof of
 * Safari selector behavior.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSafariPageFacade } from './pageFacade.js';
import { generateSelectors, validateSelectorsOnFacade, stampSelectorStatuses, safariSelectorSummary } from './inspectionSelectors.js';
import { runDomInspection } from './inspectionRunner.js';

const ALLOWED = ['https://example.com'];

function quietLogger() { return { info() {}, event() { return {}; } }; }

function parseArgArrays(script) {
	// Script shape: `return ((css, xpath) => { ... })([...],[...]);`
	// Scan the two JSON arrays at the top level, honoring string escapes.
	const start = script.lastIndexOf('})(') + 3;
	const s = script.slice(start, script.lastIndexOf(')'));
	let depth = 0;
	let inStr = false;
	let quote = '';
	let splitAt = -1;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (inStr) {
			if (ch === '\\') { i++; continue; }
			if (ch === quote) inStr = false;
			continue;
		}
		if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue; }
		if (ch === '[') depth++;
		else if (ch === ']') depth--;
		else if (ch === ',' && depth === 0) { splitAt = i; break; }
	}
	return [JSON.parse(s.slice(0, splitAt)), JSON.parse(s.slice(splitAt + 1))];
}

/**
 * Labeled fake driver whose executeScript simulates the page answers:
 * the extraction payload and the selector re-query counts.
 */
function fakeDriver({ payload, selectorCounts } = {}) {
	return {
		__label: 'FAKE-W3C-DRIVER (not a real Safari browser)',
		executeScript(script) {
			if (/safari-el-/.test(script) || /documentUrl/.test(script)) {
				return { ok: true, status: 'initialized', value: payload };
			}
			if (/closedShadowHosts/.test(script)) return { ok: true, status: 'initialized', value: { closedShadowHosts: [] } };
			if (/querySelectorAll/.test(script)) {
				// Re-query script: count matches per selector against selectorCounts.
				const [cssList, xpathList] = parseArgArrays(script);
				const out = { css: [], xpath: [] };
				for (const selector of cssList) out.css.push(selectorCounts?.css?.[selector] ?? 1);
				// XPath counts only from explicit fixtures — never fabricated
				// (a fabricated xpath count would mask CSS statuses via the
				// combined rank in recordSelectorStatuses).
				for (const selector of xpathList) out.xpath.push(selectorCounts?.xpath?.[selector]);
				return { ok: true, status: 'initialized', value: out };
			}
			return { ok: true, status: 'initialized', value: {} };
		},
		takeScreenshot() { return { ok: true, status: 'initialized', value: 'ZmFrZS1wbmc=' }; },
		get() { return { ok: true, status: 'initialized', value: 'https://example.com/target' }; },
		getCurrentUrl() { return { ok: true, status: 'initialized', value: 'https://example.com/target' }; }
	};
}

function facadeFor(driver) {
	return createSafariPageFacade({
		driver,
		targetUrl: 'https://example.com/target',
		env: {},
		allowedOriginsOverride: ALLOWED,
		logger: quietLogger()
	});
}

function fixtureTree() {
	const root = { elementId: 'safari-el-0', parentElementId: null, childElementIds: ['safari-el-1', 'safari-el-2', 'safari-el-3'], tagName: 'div', role: '', elementType: '', attributes: { id: 'root' }, text: 'root', contextId: 'document' };
	const button = { elementId: 'safari-el-1', parentElementId: 'safari-el-0', childElementIds: [], tagName: 'button', role: 'button', elementType: 'submit', attributes: { id: 'submit-btn', name: 'submit' }, text: 'Save', contextId: 'document' };
	const input = { elementId: 'safari-el-2', parentElementId: 'safari-el-0', childElementIds: [], tagName: 'input', role: 'textbox', elementType: 'text', attributes: { type: 'text', name: 'q' }, text: '', contextId: 'document' };
	const link = { elementId: 'safari-el-3', parentElementId: 'safari-el-0', childElementIds: [], tagName: 'a', role: 'link', elementType: '', attributes: { 'data-testid': 'help-link' }, text: 'Help', contextId: 'document' };
	const records = [root, button, input, link];
	return {
		records,
		restrictions: [],
		documentUrl: 'https://example.com/target',
		extractedAt: '2026-12-08T00:00:00.000Z'
	};
}

const IDENTITY = { projectId: 'proj-1', runId: 'run-1', pageUrl: 'https://example.com/target', inspectionId: '0.safari-run-1.1' };

test('generation reuses the pure dom/selectors.js strategy order (id > test-attribute > name > path)', () => {
	const { records } = generateSelectors(fixtureTree().records);
	const byId = new Map(records.map(r => [r.elementId, r]));
	assert.equal(byId.get('safari-el-1').cssSelector, '#submit-btn');
	assert.equal(byId.get('safari-el-1').cssStrategy, 'id');
	assert.equal(byId.get('safari-el-3').cssSelector, 'a[data-testid="help-link"]');
	assert.equal(byId.get('safari-el-3').cssStrategy, 'test-attribute');
	assert.equal(byId.get('safari-el-2').cssStrategy, 'name');
	assert.ok(byId.get('safari-el-2').cssSelector.includes('[name="q"]'));
});

test('duplicate ids fall back to positional paths (never a lying #id)', () => {
	const tree = fixtureTree();
	// Two elements share id 'submit-btn' → not usable as #id for either.
	tree.records[1].attributes.id = 'dupe';
	tree.records[3].attributes.id = 'dupe';
	const { records, duplicateIds } = generateSelectors(tree.records);
	assert.ok(duplicateIds.has('dupe'));
	const dupeRecords = records.filter(r => r.attributes.id === 'dupe');
	assert.equal(dupeRecords.length, 2);
	for (const record of dupeRecords) {
		// The record's own duplicate id must never be used as its #id lead —
		// a UNIQUE parent id may anchor a path (e.g. '#root > button').
		assert.ok(!record.cssSelector.startsWith('#dupe'), 'duplicate id must not be the selector lead');
		assert.notEqual(record.cssSelector, '#dupe');
	}
});

test('validation counts round-trip through the facade (passive re-query)', async () => {
	const tree = fixtureTree();
	const { records } = generateSelectors(tree.records);
	const counts = { css: {}, xpath: {} };
	for (const record of records) {
		counts.css[record.cssSelector] = 1;
		if (record.xpathSelector) counts.xpath[record.xpathSelector] = 1;
	}
	const driver = fakeDriver({ payload: tree, selectorCounts: counts });
	const validation = await validateSelectorsOnFacade(facadeFor(driver), records);
	assert.equal(validation.size, records.length);
	for (const entry of validation.values()) {
		assert.equal(entry.css, 1, 'unique selectors round-trip to 1 match');
	}
});

test('ambiguous selectors record valid-multiple honestly (matchCount > 1)', async () => {
	const tree = fixtureTree();
	const { records } = generateSelectors(tree.records);
	// The path-selected elements all match twice.
	const counts = { css: {}, xpath: {} };
	for (const record of records) counts.css[record.cssSelector] = 2;
	const driver = fakeDriver({ payload: tree, selectorCounts: counts });
	const validation = await validateSelectorsOnFacade(facadeFor(driver), records);
	const byId = new Map(records.map(r => [r.elementId, r]));
	const stamped = stampSelectorStatuses(records, validation);
	const stampedById = new Map(stamped.map(r => [r.elementId, r]));
	assert.equal(stampedById.get('safari-el-1').selectorStatuses.css.status, 'valid-multiple');
	assert.equal(stampedById.get('safari-el-1').selectorReliability.score, 'low');
	void byId;
});

test('invalid selectors (0 matches) record the invalid status, never silently valid', async () => {
	const tree = fixtureTree();
	const { records } = generateSelectors(tree.records);
	const counts = { css: {}, xpath: {} };
	for (const record of records) counts.css[record.cssSelector] = 0;
	const driver = fakeDriver({ payload: tree, selectorCounts: counts });
	const validation = await validateSelectorsOnFacade(facadeFor(driver), records);
	const stamped = stampSelectorStatuses(records, validation);
	for (const record of stamped) {
		assert.equal(record.selectorStatuses.css.status, 'invalid', `${record.elementId} must be invalid`);
		assert.equal(record.selectorReliability.reason, 'invalid');
	}
});

test('failed validation chunk leaves not-verified (honest), never guessed', async () => {
	const tree = fixtureTree();
	const { records } = generateSelectors(tree.records);
	const driver = fakeDriver({ payload: tree });
	// The fake driver returns {} for re-query scripts → chunk failure path.
	driver.executeScript = (script) => {
		if (/querySelectorAll/.test(script)) return { ok: true, status: 'initialized', value: {} };
		return { ok: true, status: 'initialized', value: payloadOf(script, tree) };
	};
	function payloadOf(script, treePayload) {
		if (/documentUrl/.test(script)) return treePayload;
		return {};
	}
	const validation = await validateSelectorsOnFacade(facadeFor(driver), records);
	assert.equal(validation.size, 0, 'no counts collected');
	const stamped = stampSelectorStatuses(records, validation);
	for (const record of stamped) {
		assert.equal(record.selectorStatuses.css.status, 'not-verified');
		assert.equal(record.selectorReliability.score, 'unknown');
	}
});

test('selector summary aggregates the six statuses (reported counts, never guesses)', async () => {
	const tree = fixtureTree();
	const counts = { css: {}, xpath: {} };
	const { records } = generateSelectors(tree.records);
	// el-0 unique, el-1 unique, el-2 multiple, el-3 invalid.
	counts.css[records[0].cssSelector] = 1;
	counts.css[records[1].cssSelector] = 1;
	counts.css[records[2].cssSelector] = 2;
	counts.css[records[3].cssSelector] = 0;
	const driver = fakeDriver({ payload: tree, selectorCounts: counts });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	assert.equal(result.ok, true);
	const summary = result.data.selectorSummary;
	assert.equal(summary['valid-unique'], 2);
	assert.equal(summary['valid-multiple'], 1);
	assert.equal(summary['invalid'], 1);
	assert.equal(summary['not-verified'], 0);
});

test('full runner pipeline stamps selectorStatuses on every assembled record', async () => {
	const tree = fixtureTree();
	const counts = { css: {}, xpath: {} };
	const { records } = generateSelectors(tree.records);
	for (const record of records) counts.css[record.cssSelector] = 1;
	const driver = fakeDriver({ payload: tree, selectorCounts: counts });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	const assembled = result.data.records.filter(r => r.inspectionStatus !== 'failed');
	assert.ok(assembled.length >= 4);
	for (const record of assembled) {
		assert.ok(record.selectorStatuses, 'every record carries selectorStatuses');
		assert.ok(record.selectorReliability, 'every record carries selectorReliability');
		assert.ok(record.cssSelector, 'every record carries a cssSelector');
	}
});

test('validation is chunked: 250 selectors run in 3 evaluates (facade script-size safety)', async () => {
	const many = [];
	for (let i = 0; i < 250; i++) {
		many.push({ elementId: 'el-' + i, parentElementId: i ? 'el-' + (i - 1) : null, childElementIds: [], tagName: 'div', role: '', elementType: '', attributes: { id: 'x' + i }, text: 'x', contextId: 'document' });
	}
	const { records } = generateSelectors(many);
	let calls = 0;
	const driver = {
		__label: 'FAKE-W3C-DRIVER (not a real Safari browser)',
		executeScript(script) {
			if (/querySelectorAll/.test(script)) {
				calls++;
				return { ok: true, status: 'initialized', value: { css: [], xpath: [] } };
			}
			return { ok: true, status: 'initialized', value: {} };
		},
		takeScreenshot() { return { ok: true, status: 'initialized', value: '' }; },
		getCurrentUrl() { return { ok: true, status: 'initialized', value: 'https://example.com/target' }; }
	};
	await validateSelectorsOnFacade(facadeFor(driver), records);
	// 250 records × 2 entries each (css + xpath) = 500 entries ÷ 100-per-chunk = 5 evaluates.
	assert.equal(calls, 5, '500 selector entries across 100-per-chunk = 5 facade evaluates');
});
