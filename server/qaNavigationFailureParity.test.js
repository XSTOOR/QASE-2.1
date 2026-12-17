/**
 * #24400/#24401 — navigation-diagnostics block parity: the .pdf (HTML
 * builder) and .md (markdown builder) renderers BOTH include the structured
 * navigationFailure block, and omit it entirely (byte-identical) when the
 * run has no record.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReportHtml } from './reportPdf.js';
import { buildReportMarkdown } from './report.js';

function makeSession(report) {
	return {
		id: '00000000-0000-4000-8000-000000000000',
		title: 'Example',
		mode: 'qa',
		createdAt: 1735689600000,
		updatedAt: 1735689600000,
		status: 'done',
		targetUrl: 'https://drytis.com/',
		device: 'desktop',
		messages: [],
		activities: [],
		todos: [],
		findings: [],
		secretNames: [],
		report
	};
}

const navigationFailure = {
	category: 'browser_launch',
	targetUrl: 'https://drytis.com/',
	browser: 'Safari',
	browserVersion: '26.5',
	engine: 'webkit',
	executionHost: 'the QASE host (Playwright WebKit — Safari engine-equivalent, not real Safari)',
	executionHostReal: false,
	executionStage: 'Navigation',
	originalError: 'error while loading shared libraries: libgstreamer-1.0.so.0: cannot open shared object file',
	attemptCount: 1,
	attempts: [{ attempt: 1, category: 'browser_launch', message: 'error while loading shared libraries…', ts: 1760000000000 }],
	ts: 1760000000000,
	headline: 'Safari 26.5 could not load https://drytis.com/ — browser_launch.',
	recommendedAction: 'The browser engine failed to launch on the QASE host. Check the engine bundle and its system libraries…'
};

test('PDF HTML includes the navigation diagnostics block with real fields', () => {
	const html = buildReportHtml(makeSession({ verdict: 'blocked', summary: 'QASE could not load the site.', navigationFailure }));
	assert.match(html, /Navigation diagnostics/);
	assert.match(html, /browser_launch/);
	assert.match(html, /libgstreamer-1\.0\.so\.0/);
	assert.match(html, /engine-equivalent/);
	assert.match(html, /Recommended action/);
	assert.match(html, /https:\/\/drytis\.com\//);
});

test('PDF HTML without navigationFailure has no diagnostics block (legacy parity)', () => {
	const html = buildReportHtml(makeSession({ verdict: 'pass', summary: 'Fine.' }));
	assert.doesNotMatch(html, /Navigation diagnostics/);
	assert.doesNotMatch(html, /Error category/);
});

test('Markdown report includes the navigation diagnostics block', () => {
	const md = buildReportMarkdown(makeSession({ verdict: 'blocked', summary: 'QASE could not load the site.', navigationFailure }));
	assert.match(md, /## Navigation diagnostics/);
	assert.match(md, /Error category:\*\* browser_launch/);
	assert.match(md, /libgstreamer/);
	assert.match(md, /Recommended action/);
	assert.match(md, /engine-equivalent/);
});

test('Markdown report without navigationFailure has no diagnostics block', () => {
	const md = buildReportMarkdown(makeSession({ verdict: 'pass', summary: 'Fine.' }));
	assert.doesNotMatch(md, /## Navigation diagnostics/);
});
