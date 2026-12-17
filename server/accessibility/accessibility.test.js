/**
 * Accessibility analysis unit tests (DOM Intelligence Phase 6, #22035).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { A11Y_VERSION, A11Y_STATUS, aggregateA11yStatus, createA11yReport } from './status.js';
import {
	checkNamelessInteractive, checkImageAlt, checkInputLabel,
	checkHeadingStructure, checkLandmarks, checkKeyboardSanity, checkAriaSanity,
	checkFocusVisibility, applyCustomChecks,
} from './checks.js';
import { WCAG_MAP, mapToWcag, criteriaSummary } from './mapping.js';
import { runAccessibilityAnalysis } from './engine.js';
import { accessibilityEnabled, attachAccessibilityMonitor } from './accessibilityBridge.js';

// --- status ---

test('status: aggregate + report skeleton', () => {
	assert.equal(aggregateA11yStatus([A11Y_STATUS.COMPLETED, A11Y_STATUS.PARTIAL]), A11Y_STATUS.PARTIAL);
	assert.equal(aggregateA11yStatus([A11Y_STATUS.FAILED]), A11Y_STATUS.FAILED);
	assert.equal(aggregateA11yStatus([A11Y_STATUS.SKIPPED]), A11Y_STATUS.SKIPPED);
	assert.equal(aggregateA11yStatus([]), A11Y_STATUS.COMPLETED);
	const { report, finalize } = createA11yReport({ url: 'https://x.example' });
	assert.equal(report.version, A11Y_VERSION);
	assert.ok(finalize().completedAt);
});

// --- custom checks ---

test('check: nameless interactive flagged; named and aria-hidden NOT', () => {
	const findings = checkNamelessInteractive({
		interactive: [
			{ selector: 'button#empty', tag: 'button', role: '', name: '', tabindex: null, hasHref: false, ariaHidden: false, type: '' },
			{ selector: 'button#ok', tag: 'button', role: '', name: 'Submit', tabindex: null, hasHref: false, ariaHidden: false, type: '' },
			{ selector: 'button#hidden', tag: 'button', role: '', name: '', tabindex: null, hasHref: false, ariaHidden: true, type: '' },
		],
	});
	assert.equal(findings.length, 1);
	assert.equal(findings[0].severity, 'high');
	assert.ok(findings[0].selector.includes('#empty'));
});

test('check: image alt missing/filename flagged; alt present and decorative NOT', () => {
	const findings = checkImageAlt({
		images: [
			{ selector: 'img#no-alt', alt: null, src: 'photo.jpg', decorative: false },
			{ selector: 'img#empty-alt', alt: '', src: 'x.png', decorative: false },
			{ selector: 'img#file-alt', alt: 'hero.jpg', src: 'hero.jpg', decorative: false },
			{ selector: 'img#good', alt: 'A dog on a beach', src: 'dog.jpg', decorative: false },
			{ selector: 'img#decorative', alt: null, src: 'spacer.gif', decorative: true },
		],
	});
	assert.equal(findings.length, 3, `missing, empty, filename (got ${findings.length})`);
	const rules = findings.map(f => f.rule).sort();
	assert.deepEqual(rules, ['image-alt-filename', 'image-alt-missing', 'image-alt-missing']);
});

test('check: unlabeled input flagged; labeled NOT; hidden skipped', () => {
	const findings = checkInputLabel({
		inputs: [
			{ selector: 'input#anon', type: 'text', name: '', tabindex: null, required: false, placeholder: false },
			{ selector: 'input#named', type: 'email', name: 'Email address', tabindex: null, required: false, placeholder: false },
			{ selector: 'input#hid', type: 'hidden', name: '', tabindex: null, required: false, placeholder: false },
			{ selector: 'input#pwd', type: 'password', name: 'Password', tabindex: null, required: false, placeholder: false },
		],
	});
	assert.equal(findings.length, 1);
	assert.ok(findings[0].selector.includes('#anon'));
});

test('check: heading skips flagged in order', () => {
	const findings = checkHeadingStructure({
		headings: [
			{ level: 1, text: 'Title', selector: 'h1' },
			{ level: 4, text: 'Skipped', selector: 'h4' },
			{ level: 5, text: 'Fine', selector: 'h5' },
			{ level: 2, text: 'Back up', selector: 'h2' },
		],
	});
	assert.equal(findings.length, 1);
	assert.ok(findings[0].actual.includes('h1') && findings[0].actual.includes('h4'));
});

test('check: main landmark missing flagged; present NOT', () => {
	assert.equal(checkLandmarks({ landmarks: { main: false } }).length, 1);
	assert.equal(checkLandmarks({ landmarks: { main: true } }).length, 0);
});

test('check: full landmark table — nav/header/footer missing each flagged once', () => {
	const findings = checkLandmarks({ landmarks: { main: true, nav: false, header: false, footer: false } });
	const rules = findings.map(f => f.rule).sort();
	assert.deepEqual(rules, ['landmark-footer-missing', 'landmark-header-missing', 'landmark-nav-missing']);
	for (const f of findings) assert.equal(f.severity, 'low');
});

test('check: complete landmarks page → zero findings', () => {
	assert.equal(checkLandmarks({ landmarks: { main: true, nav: true, header: true, footer: true } }).length, 0);
});

test('check: focus visibility — invisible indicator flagged; outline/shadow NOT', () => {
	const findings = checkFocusVisibility({
		probed: [
			{ selector: 'button#bare', tag: 'button', outlineVisible: false, shadowVisible: false, outlineWidth: '0px', outlineStyle: 'none', outlineColor: 'rgb(0, 0, 0)' },
			{ selector: 'button#outlined', tag: 'button', outlineVisible: true, shadowVisible: false, outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'rgb(59, 130, 246)' },
			{ selector: 'button#shadowed', tag: 'button', outlineVisible: false, shadowVisible: true, outlineWidth: '0px', outlineStyle: 'none', outlineColor: 'rgb(0, 0, 0)' },
		],
	});
	assert.equal(findings.length, 1);
	assert.equal(findings[0].rule, 'focus-indicator-invisible');
	assert.equal(findings[0].severity, 'high');
	assert.ok(findings[0].selector.includes('#bare'));
	assert.ok(findings[0].actual.includes('outline: none') || findings[0].actual.includes('no outline'));
});

test('mapping: focus-indicator-invisible → WCAG 2.4.7 AA', () => {
	const m = mapToWcag('focus-indicator-invisible');
	assert.deepEqual(m.criteria, ['2.4.7']);
	assert.equal(m.severity, 'high');
});

test('check: positive tabindex flagged; 0 and -1 NOT', () => {
	const findings = checkKeyboardSanity({
		interactive: [
			{ selector: 'button#t3', tabindex: '3' },
			{ selector: 'button#t0', tabindex: '0' },
		],
		inputs: [
			{ selector: 'input#tm1', type: 'text', tabindex: '-1' },
		],
	});
	assert.equal(findings.length, 1);
	assert.ok(findings[0].selector.includes('#t3'));
});

test('check: a[role=button] with href flagged', () => {
	const findings = checkAriaSanity({
		interactive: [
			{ selector: 'a#fake-btn', tag: 'a', role: 'button', hasHref: true, name: 'Go' },
			{ selector: 'a#plain', tag: 'a', role: '', hasHref: true, name: 'Home' },
		],
	});
	assert.equal(findings.length, 1);
});

test('applyCustomChecks: never throws on malformed facts', () => {
	assert.deepEqual(applyCustomChecks({ interactive: null }), []);
	assert.deepEqual(applyCustomChecks(null), []);
});

// --- mapping ---

test('mapping: known ids map to WCAG criteria with levels', () => {
	const c = mapToWcag('nameless-interactive');
	assert.deepEqual(c.criteria, ['4.1.2']);
	assert.equal(c.level, 'A');
	const contrast = mapToWcag('color-contrast');
	assert.equal(contrast.level, 'AA');
});

test('mapping: unknown id → honest Unmapped, still a finding severity', () => {
	const u = mapToWcag('some-new-axe-rule', { impact: 'serious' });
	assert.deepEqual(u.criteria, ['Unmapped']);
	assert.equal(u.severity, 'high');
});

test('mapping: axe impact outranks map default', () => {
	const m = mapToWcag('image-alt', { impact: 'critical' });
	assert.equal(m.severity, 'critical');
});

test('mapping: criteriaSummary counts per criterion', () => {
	const summary = criteriaSummary([
		{ data: { criteria: ['4.1.2'] } },
		{ data: { criteria: ['4.1.2', '1.3.1'] } },
		{ data: { criteria: ['4.1.2'] } },
	]);
	assert.equal(summary['4.1.2'], 3);
	assert.equal(summary['1.3.1'], 1);
});

test('mapping: every custom-check rule id is in the map', () => {
	for (const id of ['nameless-interactive', 'image-alt-missing', 'image-alt-filename', 'input-unlabeled', 'heading-level-skip', 'landmark-main-missing', 'positive-tabindex', 'aria-role-conflict']) {
		assert.ok(WCAG_MAP[id], `${id} mapped`);
	}
});

// --- engine ---

test('engine: malformed page → honest failed, commit attempted', async () => {
	const commits = [];
	const report = await runAccessibilityAnalysis({
		session: { runId: 'r1', targetUrl: 'https://x.example' },
		runStore: { commit: async (s, type, payload) => { commits.push({ type, payload }); return s; } },
		page: {},
	});
	assert.equal(report.status, 'failed');
	assert.ok(report.error);
	assert.equal(commits.length, 1);
	assert.equal(commits[0].type, 'accessibility-analysis');
});

test('engine: abort → skipped before work', async () => {
	const controller = new AbortController();
	controller.abort();
	const report = await runAccessibilityAnalysis({ session: { runId: 'r1' }, page: { evaluate: () => {} }, signal: controller.signal });
	assert.equal(report.status, 'skipped');
});

// --- bridge ---

test('bridge: disabled → null; flags literal true only', () => {
	assert.equal(attachAccessibilityMonitor({ enabled: false }), null);
	assert.equal(accessibilityEnabled({}, 'qa'), false);
	assert.equal(accessibilityEnabled({ QASE_QA_ACCESSIBILITY_ANALYSIS: 'true' }, 'qa'), true);
	assert.equal(accessibilityEnabled({ QASE_SQA_ACCESSIBILITY_ANALYSIS: 'true' }, 'sqa'), true);
	assert.equal(accessibilityEnabled({ QASE_FOUNDER_ACCESSIBILITY_ANALYSIS: 'true' }, 'founder'), true);
	assert.equal(accessibilityEnabled({ QASE_QA_ACCESSIBILITY_ANALYSIS: 'yes' }, 'qa'), false);
});
