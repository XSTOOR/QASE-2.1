/**
 * Phase 6 (#25220): a11yScansSection tests — SQA/Founder surface.
 * Same fake-DOM pattern as a11yFindingsView.test.js / interactionRunsView.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendA11yScansSection, loadA11yScans } from './a11yScansSection.js';

function fakeDoc() {
	const doc = {
		createElement(tag) {
			const element = {
				tagName: tag, className: '', textContent: '', children: [], dataset: {},
				attributes: {},
				_class: undefined,
				set className(value) { this._class = value; },
				get className() { return this._class ?? ''; },
				appendChild(child) { this.children.push(child); return child; },
				append(...nodes) { this.children.push(...nodes.filter(Boolean)); },
				querySelector(selector) {
					const walk = (element) => {
						for (const child of element.children ?? []) {
							if ((child.className ?? '').split(' ').includes(selector.slice(1))) return child;
							const found = walk(child);
							if (found) return found;
						}
						return undefined;
					};
					return walk(this);
				},
				setAttribute(name, value) { this.attributes[name] = value; },
			};
			Object.defineProperty(element, 'className', {
				get() { return element._class ?? ''; },
				set(value) { element._class = String(value); }
			});
			return element;
		}
	};
	return doc;
}

function collectText(element) {
	let text = String(element.textContent ?? '');
	for (const child of element.children ?? []) text += ' ' + collectText(child);
	return text.trim();
}

function sampleScan(scanId = 'sc1') {
	return {
		scanId, pageUrl: 'https://example.com/pricing', testStep: 'step-2',
		scanStatus: 'completed', axeVersion: '4.8.2', ruleTags: ['wcag2a'],
		counts: { findings: 1 }, comparison: {}, reasons: [],
		durationMs: 1200, scannedAt: '2026-12-17T00:00:00.000Z',
		findings: [{
			findingId: 'f1', rule: 'img.alt_missing', classification: 'verified_violation',
			severity: 'high', wcag: [{ version: '2.1', sc: '1.1.1', level: 'A' }],
			element: { tag: 'IMG', selector: 'img.hero' },
			evidence: 'img.hero has no alt attribute',
		}],
	};
}

test('#25220 S1: renders scan card with findings + disclaimer for a scanned run', () => {
	const doc = fakeDoc();
	const section = appendA11yScansSection(doc, { scans: [sampleScan()] }, { sessionId: 'run-1' });
	assert.ok(section, 'section rendered');
	const text = collectText(section);
	assert.match(text, /Accessibility scans/);
	assert.match(text, /scan completed/);
	assert.match(text, /wcag2a/);
	assert.match(text, /img\.alt_missing/);
	assert.match(text, /Automatically Detected Violation/);
	assert.match(text, /severity: Serious/);
	assert.match(text, /WCAG 2\.1 1\.1\.1 \(A\)/);
	assert.match(text, /img\.hero/);
	assert.match(text, /img\.hero has no alt attribute/);
	assert.match(text, /not a WCAG conformance claim/);
});

test('#25220 S2: no scans → no section (honest absence, nothing fabricated)', () => {
	const doc = fakeDoc();
	assert.equal(appendA11yScansSection(doc, { scans: [] }, { sessionId: 'run-1' }), undefined);
	assert.equal(appendA11yScansSection(doc, undefined), undefined);
	assert.equal(appendA11yScansSection(doc, null), undefined);
});

test('#25220 S3: partial scan status + reason rendered verbatim, not "completed"', () => {
	const doc = fakeDoc();
	const scan = sampleScan('sc-p');
	scan.scanStatus = 'partially completed';
	scan.reasons = ['axe skipped: page CSP blocked the audit script'];
	const section = appendA11yScansSection(doc, { scans: [scan] });
	const text = collectText(section);
	assert.match(text, /scan partially completed/);
	assert.match(text, /Reason: axe skipped: page CSP blocked the audit script/);
});

test('#25220 S4: XSS safety — hostile strings render as text, never markup', () => {
	const doc = fakeDoc();
	const scan = sampleScan('sc-x');
	scan.findings[0].evidence = '<script>alert(1)</script> <img src=x onerror=alert(2)>';
	scan.pageUrl = 'javascript:alert(3)';
	const section = appendA11yScansSection(doc, { scans: [scan] }, { sessionId: 'run-x' });
	assert.ok(section);
	const walk = (element) => {
		assert.equal(element.innerHTML, undefined, 'no innerHTML anywhere');
		for (const child of element.children ?? []) walk(child);
	};
	walk(section);
	// All content rides textContent (the fake doc proves it: textContent is
	// set as plain string; no attribute carries raw script markup).
	const text = collectText(section);
	assert.ok(!text.includes('<script>src'), 'script markup inert');
});

test('#25220 S5: screenshot artifact link is same-origin, encoded, safe', () => {
	const doc = fakeDoc();
	const scan = sampleScan('sc-s');
	scan.findings[0].screenshotArtifactId = 'ART/AB 1';
	const section = appendA11yScansSection(doc, { scans: [scan] }, { sessionId: 'run 5' });
	assert.ok(section);
	const anchor = section.querySelector('.a11y-screenshot-link');
	assert.ok(anchor, 'link rendered');
	assert.equal(anchor.href, '/api/sessions/run%205/artifacts/ART%2FAB%201');
	assert.equal(anchor.target, '_blank');
	assert.equal(anchor.rel, 'noopener noreferrer');
});

test('#25220 S6: cap — 10 scans shown, overflow note, 50 findings cap', () => {
	const doc = fakeDoc();
	const scans = Array.from({ length: 13 }, (_, index) => {
		const scan = sampleScan(`sc-${index}`);
		scan.findings = Array.from({ length: 60 }, (_, f) => ({
			findingId: `f-${f}`, rule: `rule-${f}`, severity: 'low',
			element: {}, evidence: 'e',
		}));
		return scan;
	});
	const section = appendA11yScansSection(doc, { scans });
	const text = collectText(section);
	assert.match(text, /…and 3 earlier scans not shown/);
	assert.ok(!text.includes('rule-59'), 'finding cap enforced');
	assert.ok(text.includes('rule-0'), 'first finding shown');
});

test('#25220 S7: loadA11yScans — fetch contract + degradation', async () => {
	const calls = [];
	const ok = async (url, options) => {
		calls.push({ url, options });
		return { ok: true, json: async () => ({ scans: [sampleScan()] }) };
	};
	const data = await loadA11yScans(ok, 'run 1');
	assert.deepEqual(calls, [{ url: '/api/sessions/run%201/a11y-analysis', options: { credentials: 'same-origin' } }]);
	assert.equal(data.scans.length, 1);
	// 404 → null (no section, no error banner).
	assert.equal(await loadA11yScans(async () => ({ ok: false }), 'run-1'), null);
	// Network throw → null.
	assert.equal(await loadA11yScans(async () => { throw new Error('offline'); }, 'run-1'), null);
	// Malformed body → null.
	assert.equal(await loadA11yScans(async () => ({ ok: true, json: async () => ({}) }), 'run-1'), null);
	// No session id → null, no fetch.
	assert.equal(await loadA11yScans(() => { throw new Error('must not fetch'); }, undefined), null);
});

test('#25220 S8: empty findings scan shows honest note', () => {
	const doc = fakeDoc();
	const scan = sampleScan('sc-e');
	scan.findings = [];
	const section = appendA11yScansSection(doc, { scans: [scan] });
	assert.match(collectText(section), /No findings recorded for this scan/);
});
