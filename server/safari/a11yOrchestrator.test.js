/**
 * Phase 07 · ticket #23886 tests — orchestrator + report.
 * HONESTY: labeled fake facades/drivers. No Safari behavior claimed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runSafariA11yScan } from './a11yOrchestrator.js';
import { buildSafariA11yReport } from './a11yReport.js';
import { SAFARI_A11Y_EXTRACTION_SCRIPT } from './a11yExtractionScript.js';

// labeled fake facade: extraction script → tiny DOM payload; axe → sample result
function extractionPayload() {
	// Mirrors the REAL in-page extraction contract: accessibleNameParts per
	// element (the in-page namePartsOf harvest), text, geometry/state
	// defaults. Labeled fake — no Safari behavior claimed.
	const rec = (elementId, parent, children, tagName, attributes, directText) => ({
		elementId, parentElementId: parent, childElementIds: children, childCount: children.length,
		tagName, attributes,
		text: directText, directText,
		accessibleNameParts: { text: directText, directText, ariaLabelledby: '', ariaLabel: '', alt: '', title: '', value: '' },
		rect: { x: 0, y: 0, width: tagName === 'img' ? 100 : 60, height: 20 },
		visibilityState: 'visible',
		state: {}, computed: { display: 'block' }
	});
	return {
		ok: true,
		url: 'https://example.test/page',
		documentTitle: 'Example page',
		records: [
			rec('safari-el-1', null, ['safari-el-2'], 'html', { lang: 'en' }, ''),
			rec('safari-el-2', 'safari-el-1', ['safari-el-3'], 'body', {}, ''),
			rec('safari-el-3', 'safari-el-2', ['safari-el-4', 'safari-el-5'], 'main', {}, ''),
			rec('safari-el-4', 'safari-el-3', [], 'img', { src: 'hero.jpg' }, ''),
			rec('safari-el-5', 'safari-el-3', [], 'button', {}, 'Save')
		],
		restrictions: []
	};
}

const axeSample = {
	testEngine: { version: '4.14.1' },
	url: 'https://example.test/page',
	violations: [{
		id: 'button-name', impact: 'critical', help: 'Buttons must have discernible text',
		tags: ['cat.name-role-value', 'wcag2a', 'wcag412'],
		nodes: [{ html: '<button></button>', target: ['button'], failureSummary: 'Fix: add text' }]
	}],
	incomplete: [], passes: [{ id: 'region' }]
};

function fakeScanFacade() {
	return {
		evaluate: async (script) => {
			const s = String(script);
			// Phase 14 #24100: module scripts are trusted-probe marked String
			// objects — coerce before routing. Route on the payload shape.
			if (s.startsWith('\n(() => {\n\tconst records = [];')) return extractionPayload();
			if (s.includes('window.axe.run')) return axeSample;
			if (s.includes('delete window.axe')) return true;
			if (s.includes('__safariFocusTracker')) return { ok: true, sequence: [], active: { tag: 'body', isBody: true } };
			return { ok: true };
		},
		addScriptTag: async () => undefined
	};
}

test('ORCH: full pipeline without driver — static checks + axe run, keyboard honestly blocked (#23886)', async () => {
	const scan = await runSafariA11yScan({ driver: null, facade: fakeScanFacade(), pageUrl: 'https://example.test/page', projectId: 'p1' });
	assert.equal(scan.status, 'partially-completed', 'blocked keyboard → partially-completed overall');
	assert.equal(scan.checks.extraction.status, 'completed');
	assert.equal(scan.checks.keyboard.status, 'blocked');
	assert.match(scan.checks.keyboard.issues[0].reason, /Not Executed/);
	// static checks ran over the Safari records (reused pure modules)
	assert.equal(scan.checks.names.status, 'completed');
	assert.equal(scan.checks.aria.status, 'completed');
	// unnamed img finding from the reused check; the fixture's button IS
	// named ('Save') so no name finding — correct behavior, not a gap
	const rules = scan.findings.map(f => f.rule);
	assert.ok(rules.some(r => r.startsWith('images.')), 'image finding from reused check');
	// axe finding present
	assert.ok(rules.includes('axe.button-name'), 'axe finding present');
	// tree capability honestly declared
	assert.equal(scan.treeCapabilityDeclaration.support, 'not_supported');
});

test('ORCH: extraction failure → static checks skipped with reasons, scan failed honestly (#23886)', async () => {
	const facade = {
		evaluate: async (s) => String(s).includes('window.axe.run') ? axeSample : null,
		addScriptTag: async () => undefined
	};
	const scan = await runSafariA11yScan({ driver: null, facade, pageUrl: 'x' });
	assert.equal(scan.checks.extraction.status, 'failed');
	assert.equal(scan.checks.names.status, 'skipped');
	assert.match(scan.checks.names.issues[0].reason, /extraction failed/i);
});

test('ORCH: dedupe consolidates duplicate axe observations (#23886)', async () => {
	const duplicated = JSON.parse(JSON.stringify(axeSample));
	duplicated.violations[0].nodes.push({ html: '<button></button>', target: ['button'], failureSummary: 'Fix: add text' });
	const facade = {
		evaluate: async (s) => String(s).includes('window.axe.run') ? duplicated : extractionPayload(),
		addScriptTag: async () => undefined
	};
	const scan = await runSafariA11yScan({ driver: null, facade, pageUrl: 'https://example.test/page' });
	const axeFindings = scan.findings.filter(f => f.rule === 'axe.button-name');
	assert.equal(axeFindings.length, 1, 'same rule+selector merged');
	assert.equal(axeFindings[0].data.occurrences, 2, 'occurrences accumulated');
});

test('REPORT: schema per §7 — severity summary, three statuses, findings detail, no-conformance claim (#23886)', async () => {
	const scan = await runSafariA11yScan({ driver: null, facade: fakeScanFacade(), pageUrl: 'https://example.test/page', projectId: 'p1' });
	const report = buildSafariA11yReport({ executionId: 'exec-1', projectId: 'p1', runId: 'r1', pageUrl: 'https://example.test/page', scan });
	assert.equal(report.execution_id, 'exec-1');
	assert.equal(report.browser, 'Safari');
	assert.equal(report.safari_version, null, 'unknown honestly null');
	assert.ok(report.accessibility_standard.includes('WCAG 2.2'));
	assert.ok(report.severity_summary);
	assert.equal(report.no_conformance_claim.disclaimer.length > 50, true);
	// three-status per check
	assert.equal(report.check_status_three.keyboard.status, 'Needs Manual Review');
	assert.equal(report.check_status_three.extraction.status, 'Passed');
	// finding detail rows carry §5 fields
	const finding = report.findings[0];
	assert.ok(['finding_id', 'category', 'wcag_criteria', 'severity', 'status', 'recommendation', 'sources'].every(k => k in finding), 'required finding fields present');
	// 14-category vocabulary
	const categories = new Set(report.findings.map(f => f.category));
	assert.ok(['Missing Alternative Text', 'Accessible Name Issue', 'WCAG Violation'].some(c => categories.has(c)));
});

test('REPORT: potential violation → Failed; inconclusive → Needs Manual Review (#23886)', () => {
	const report = buildSafariA11yReport({ scan: { status: 'completed', findings: [
		{ id: 'f1', rule: 'axe.color-contrast', classification: 'inconclusive', severity: 'medium', wcag: [], data: { sources: ['axe'] } },
		{ id: 'f2', rule: 'axe.button-name', classification: 'potential_violation', severity: 'critical', wcag: [], data: { sources: ['axe'] } }
	], checks: {}, summary: { bySeverity: {}, checksExecuted: 2, checksBlocked: 0 }, treeCapabilityDeclaration: { support: 'not_supported' } } });
	assert.equal(report.findings[0].status, 'Needs Manual Review');
	assert.equal(report.findings[1].status, 'Failed');
	// inconclusive axe finding without a curated rule prefix → Manual Verification Required
	assert.equal(report.findings[0].category, 'Manual Verification Required');
	// unknown-prefix rule with a NON-inconclusive classification falls back honestly
	const unknown = buildSafariA11yReport({ scan: { status: 'completed', findings: [
		{ id: 'f3', rule: 'safari-tree.odd', classification: 'best_practice', severity: 'low', wcag: [], data: { sources: ['safari-static'] } }
	], checks: {}, summary: {}, treeCapabilityDeclaration: { support: 'not_supported' } } });
	assert.equal(unknown.findings[0].category, 'Accessibility Tree Issue');
});

test('REPORT: sensitive values excluded — no passwords or secrets in payloads (#23886)', async () => {
	const scan = await runSafariA11yScan({ driver: null, facade: fakeScanFacade(), pageUrl: 'https://example.test/page' });
	const report = buildSafariA11yReport({ executionId: 'e', scan });
	const serialized = JSON.stringify(report);
	assert.ok(!/[Pp]assword/.test(serialized.replace(/password inputs have accessibleName scrubbed/i, '')), 'no password values');
	assert.ok(!serialized.includes('sk-'), 'no API keys');
});
