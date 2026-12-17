import test from 'node:test';
import assert from 'node:assert/strict';
import { runtimeSummaryLines, runtimeMonitorLines, runtimeDiagnosticLines, appendRuntimeCard } from './runtimeFindingsView.js';

function makeCreate() {
	const doc = {
		createElement(tag) {
			const node = {
				tagName: tag, children: [], className: '', _text: '',
				set textContent(v) { this._text = String(v); this.children = []; },
				get textContent() { return this.children.map(c => c.textContent).join('') || this._text; },
				append(...nodes) { for (const n of nodes) { if (typeof n === 'string') this._text += n; else this.children.push(n); } },
			};
			return node;
		},
	};
	return (tag, className, text) => {
		const node = doc.createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};
}

const sampleData = {
	executed: true,
	status: 'completed',
	source: 'session:domIntelPhaseReports.runtime',
	diagnostics: [
		{ diagnosticId: 'rt-1', kind: 'http_response', diagnosticClass: 'HTTP Server Error', severity: 'high', httpStatus: 500, pageUrl: 'https://qa.example/register', text: 'POST /api/register 500', details: {} },
		{ diagnosticId: 'rt-2', kind: 'unhandledrejection', diagnosticClass: 'Promise Failure', severity: 'medium', text: 'Request failed during registration', details: {} },
	],
	summary: {
		cycles: 1, records: 3, successful: 1, http4xx: 0, http5xx: 1,
		failedRequests: 0, aborted: 0, runtimeErrors: 0, promiseRejections: 1,
		cors: 0, mixedContent: 0, slowApi: 0,
	},
	monitor: { attached: true, drained: true, cycles: 1, coverage: { requests: { aggregate: 'full' } }, limitations: ['spv-unavailable'] },
};

test('runtimeSummaryLines shows only non-zero stats with labels', () => {
	const lines = runtimeSummaryLines(sampleData);
	const text = lines.join(' · ');
	assert.match(text, /1 runtime cycles/);
	assert.match(text, /3 diagnostic records/);
	assert.match(text, /1 HTTP 5xx responses/);
	assert.match(text, /1 unhandled promise rejections/);
	assert.doesNotMatch(text, /CORS observations/, 'zero-valued stats omitted');
	assert.doesNotMatch(text, /mixed-content/, 'zero-valued stats omitted');
});

test('runtimeMonitorLines: attached, drained, coverage and limitations', () => {
	const lines = runtimeMonitorLines(sampleData);
	assert.match(lines.join(' '), /monitor attached/);
	assert.match(lines.join(' '), /events drained/);
	assert.match(lines.join(' '), /request coverage: full/);
	assert.match(lines.join(' '), /limitation: spv-unavailable/);
	const none = runtimeMonitorLines({ monitor: null });
	assert.deepEqual(none, []);
});

test('runtimeDiagnosticLines: class · severity · status header + text + page', () => {
	const lines = runtimeDiagnosticLines(sampleData.diagnostics[0]);
	assert.match(lines[0], /HTTP Server Error/);
	assert.match(lines[0], /severity.*high|high/);
	assert.match(lines[0], /HTTP 500/);
	assert.equal(lines[1], 'POST /api/register 500');
	assert.match(lines[2], /page: https:\/\/qa\.example\/register/);
	const rejection = runtimeDiagnosticLines(sampleData.diagnostics[1]);
	assert.match(rejection[0], /Promise Failure/);
});

test('appendRuntimeCard renders stats + monitor + records; nothing without data', () => {
	const create = makeCreate();
	const card = create('section', 'qe-card');
	const result = appendRuntimeCard(card, create, sampleData, { sessionId: 'sess-1' });
	assert.ok(result, 'card returned');
	const text = JSON.stringify(card.textContent);
	assert.match(text, /Network & runtime diagnostics/);
	assert.match(text, /HTTP Server Error/);
	assert.match(text, /monitor attached/);

	const emptyCard = create('section', 'qe-card');
	assert.equal(appendRuntimeCard(emptyCard, create, { executed: false, diagnostics: [] }), undefined);
	assert.equal(appendRuntimeCard(emptyCard, create, null), undefined);
	assert.equal(appendRuntimeCard(emptyCard, create, { executed: true, diagnostics: [] }), undefined, 'executed but zero records renders nothing');
	assert.equal(emptyCard.children.length, 0, 'no card content without real diagnostics');
});
