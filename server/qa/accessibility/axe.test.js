import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { normalizeAxeResults, resolveAxeTags, validateAxeTags, AXE_SCRIPT_PATH, runAxeScan } from './axe.js';

const FIXTURE = 'file://' + path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/a11y-fixture.html');

/** Minimal axe result payload (the shape axe.run() resolves with). */
function axePayload(overrides = {}) {
	return {
		testEngine: { name: 'axe-core', version: '4.14.1' },
		testRunner: { name: 'default' },
		violations: [
			{
				id: 'button-name',
				impact: 'critical',
				tags: ['cat.name-role-value', 'wcag2a', 'wcag412', 'TTv5'],
				description: 'Ensures buttons have discernible text',
				help: 'Buttons must have discernible text',
				helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/button-name?application=axecore',
				nodes: [
					{ target: ['#btn-x'], html: '<button id="btn-x"></button>', failureSummary: 'Fix all of the following:\n  Element has empty text\n  Element has no value attribute', any: [], all: [], none: [] }
				]
			}
		],
		incomplete: [
			{
				id: 'color-contrast',
				impact: 'serious',
				tags: ['cat.color', 'wcag2aa', 'wcag143'],
				description: 'Ensure contrast ratio is sufficient',
				help: 'Elements must meet minimum color contrast ratio',
				nodes: [{ target: ['#lbl'], html: '<label for="lbl">Email</label>' }]
			}
		],
		passes: [{ id: 'region', nodes: [] }],
		inapplicable: [{ id: 'aria-valid-attr', nodes: [] }],
		url: 'https://fixture.test/',
		timestamp: 1700000000000,
		...overrides
	};
}

test('resolveAxeTags: default covers WCAG 2.0/2.1/2.2 A+AA', () => {
	assert.equal(resolveAxeTags(undefined), 'wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa');
	assert.equal(resolveAxeTags(''), 'wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa');
	assert.equal(resolveAxeTags('wcag2a'), 'wcag2a');
});

test('normalizeAxeResults maps violations and incomplete to shared findings', () => {
	const scan = normalizeAxeResults(axePayload(), { pageUrl: 'https://fixture.test/', stepId: 's1' });
	assert.equal(scan.check, 'axe');
	assert.equal(scan.status, 'completed');
	const v = scan.findings.find(f => f.data.ruleId === "axe.button-name");
	assert.ok(v, 'violation becomes a finding');
	assert.equal(v.source, 'a11y');
	assert.equal(v.detector, 'a11y.axe.button-name');
	assert.deepEqual(v.data.sources, ['axe']);
	assert.equal(v.data.axeImpact, 'critical');
	assert.deepEqual(new Set(v.data.axeTags.map(s => s.toLowerCase())), new Set(['cat.name-role-value', 'ttv5', 'wcag2a', 'wcag412']));
	assert.equal(v.evidence, '<button id="btn-x"></button>');
	assert.equal(v.url, 'https://fixture.test/');
	assert.equal(v.stepId, 's1');
	assert.equal(v.title, 'Buttons must have discernible text (axe-core button-name)');

	const incomplete = scan.findings.find(f => f.data.ruleId === "axe.color-contrast");
	assert.ok(incomplete, 'incomplete rules become inconclusive findings');
	assert.equal(incomplete.classification, 'inconclusive');
	assert.equal(incomplete.data.axeStatus, 'incomplete');
});

test('normalizeAxeResults sanitizes HTML snippets (no values leak)', () => {
	const payload = axePayload();
	payload.violations[0].nodes[0].html = '<input id="em" type="text" value="jane@corp.test">';
	const scan = normalizeAxeResults(payload, {});
	const v = scan.findings.find(f => f.data.ruleId === "axe.button-name");
	assert.ok(!v.evidence.includes('jane@corp.test'));
});

test('normalizeAxeResults caps node evidence length', () => {
	const payload = axePayload();
	payload.violations[0].nodes[0].html = `<div>${'x'.repeat(3000)}</div>`;
	const scan = normalizeAxeResults(payload, {});
	const v = scan.findings.find(f => f.data.ruleId === "axe.button-name");
	assert.ok(v.evidence.length <= 500 + '[truncated]'.length + 1);
	assert.ok(v.evidence.includes('[truncated]'));
});

test('normalizeAxeResults records engine metadata honestly', () => {
	const scan = normalizeAxeResults(axePayload(), {});
	assert.equal(scan.data.axeVersion, '4.14.1');
	assert.equal(scan.counts.violations, 1);
	assert.equal(scan.counts.incomplete, 1);
	assert.equal(scan.counts.passes, 1);
});

test('AXE_SCRIPT_PATH points at the installed local axe-core bundle', () => {
	assert.ok(existsSync(AXE_SCRIPT_PATH), `missing ${AXE_SCRIPT_PATH}`);
	const content = readFileSync(AXE_SCRIPT_PATH, 'utf8');
	assert.ok(content.includes('axe') || content.length > 100000, 'not the axe bundle');
});

test('empty axe results → completed with no findings', () => {
	const scan = normalizeAxeResults({ violations: [], incomplete: [], passes: [], inapplicable: [] }, { pageUrl: 'u' });
	assert.equal(scan.status, 'completed');
	assert.equal(scan.findings.length, 0);
});

test('scanRun helpers are exported for the engine', async () => {
	const mod = await import('./axe.js');
	assert.ok(mod.runAxeScan, 'runAxeScan exported');
});

test('runAxeScan axe.run timeout → honest partially-completed, never fabricated', async () => {
	// Page whose evaluate hangs past the timeout: addScriptTag succeeds
	// (injection OK), but axe.run never resolves.
	const page = {
		addScriptTag: async () => {},
		evaluate: async (fn, arg) => {
			if (String(fn).includes('axe') && String(arg).includes(',')) {
				await new Promise(r => setTimeout(r, 300)); // past timeoutMs below
			}
			return undefined;
		}
	};
	const scan = await runAxeScan(page, { pageUrl: 'u', timeoutMs: 100 });
	assert.equal(scan.check, 'axe');
	assert.equal(scan.status, 'partially-completed');
	assert.ok(scan.reason.includes('timeout'), `reason: ${scan.reason}`);
	assert.equal(scan.findings.length, 0, 'no fabricated findings on timeout');
});

test('normalizeAxeResults ruleId is the full axe.<id> path so wcagFor maps criteria (regression: review #21676 FAIL)', async () => {
	// The real chain: axe normalize → wcagFor. The ruleId MUST carry the
	// 'axe.' prefix or the wcag gate treats it as a custom rule and emits
	// empty criteria despite axe's own wcag412 tags being present.
	const { wcagFor } = await import('./wcag.js');
	const findings = normalizeAxeResults(axePayload(), { pageUrl: 'u', stepId: 's1' }).findings;
	const violation = findings.find(f => f.data.ruleId === 'axe.button-name');
	assert.ok(violation, `ruleId must be prefixed, got ${findings[0]?.data?.ruleId}`);
	const { wcag, note } = wcagFor(violation);
	assert.ok(wcag.length > 0, `axe tags wcag412 must yield criteria, got [] and note ${note}`);
	assert.equal(wcag[0].sc, '4.1.2');
});

test('validateAxeTags: default set valid; typo tags rejected; SC-shaped tags accepted', () => {
	assert.equal(validateAxeTags(resolveAxeTags()).valid, true, 'default tag set is valid');
	// The classic silent-zero bug: wcg22aa / wcg2a typos.
	assert.equal(validateAxeTags('wcg2a,wcg22aa').valid, false);
	assert.deepEqual(validateAxeTags('wcg2a,wcg22aa').unknown, ['wcg2a', 'wcg22aa']);
	// Valid custom sets.
	assert.equal(validateAxeTags('wcag2a').valid, true);
	assert.equal(validateAxeTags('wcag2a,wcag412,wcag111').valid, true, 'SC-shaped tags known to the registry');
	// Empty set is a misconfiguration.
	assert.equal(validateAxeTags('').valid, false);
	assert.ok(validateAxeTags('').reason.includes('empty'));
});

test('runAxeScan: typo tag set gives honest failed, never a hollow completed (zero-rule scan)', async () => {
	const page = { addScriptTag: async () => {} };
	const scan = await runAxeScan(page, { pageUrl: 'u', tags: 'wcg2a,wcg22aa' });
	assert.equal(scan.status, 'failed');
	assert.ok(scan.reason.includes('unknown tags'), `reason: ${scan.reason}`);
	assert.equal(scan.findings.length, 0);
});

test('validateAxeTags: full 4.14.1 registry inventory accepted, all typos rejected (ground truth)', () => {
	// Every tag family the pinned bundle actually defines.
	const registry = ['ACT','RGAA-1.1.1','RGAA-9.3.3','RGAAv4','TT11.a','TT12.d','TT17.a','TT2.a','TTv5',
		'best-practice','cat.aria','cat.color','cat.forms','cat.keyboard','cat.language','cat.name-role-value',
		'cat.parsing','cat.semantics','cat.sensory-and-visual-cues','cat.structure','cat.tables',
		'cat.text-alternatives','cat.time-and-media','deprecated','experimental','review-item','section508',
		'section508.22.a','section508.22.o',
		'wcag111','wcag121','wcag122','wcag131','wcag134','wcag135','wcag141','wcag1412','wcag142','wcag143',
		'wcag144','wcag146','wcag211','wcag213','wcag21a','wcag21aa','wcag221','wcag222','wcag224','wcag22aa',
		'wcag241','wcag242','wcag244','wcag249','wcag253','wcag258','wcag2a','wcag2a-obsolete','wcag2aa',
		'wcag2aaa','wcag311','wcag312','wcag325','wcag332','wcag411','wcag412'];
	for (const tag of registry) assert.ok(validateAxeTags(tag).valid, `registry tag ${tag} must validate`);
	// Shape-plausible but nonexistent SCs and plain typos all rejected.
	const typos = ['wcg2a','wcag2x','wcag9999','wcag99','wcag999','wcag4130','wcag1461','foo','cat.','RGAA-','TT99.z','wcag1'];
	for (const tag of typos) assert.ok(!validateAxeTags(tag).valid, `typo ${tag} must be rejected`);
	// A legitimate mixed custom set validates.
	assert.equal(validateAxeTags('best-practice,cat.aria,wcag412').valid, true);
});
