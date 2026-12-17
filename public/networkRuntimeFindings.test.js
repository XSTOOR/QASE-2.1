import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
	collectNetworkRuntimeIssues,
	filterNetworkRuntimeIssues,
	subcategoryOfIssue,
	networkRuntimeFacetChoices,
	buildNetworkRuntimeRerunRequest,
	appendNetworkRuntimeFindingsPanel
} from './networkRuntimeFindings.js';
import { NETWORK_RUNTIME_ISSUE_STATUSES } from './networkRuntimeIssueStatuses.js';

const issue = (id, extra = {}) => ({
	id, fingerprint: id, category: 'console-error', severity: 'low', title: `Console error ${id}`,
	detectedAt: '2026-12-12T10:00:00Z', occurrences: 1, ...extra
});

const cycle = (extra = {}) => ({ status: 'completed', steps: [{}], issues: [], ...extra });

function mockCreate() {
	const doc = { createElement: tag => ({ tag, children: [], className: '', textContent: '', dataset: {}, append(...n) { this.children.push(...n); }, addEventListener() {}, set type(v) {}, get type() { return ''; } }) };
	return (tag, className, text) => {
		const node = doc.createElement(tag);
		node.className = className ?? '';
		if (text != null) node.textContent = text;
		return node;
	};
}

test('#24430: no cycles → no issues (panel never fabricated)', () => {
	assert.deepEqual(collectNetworkRuntimeIssues({}), []);
	assert.deepEqual(collectNetworkRuntimeIssues({ domIntelPhaseReports: {} }), []);
	assert.deepEqual(collectNetworkRuntimeIssues({ domIntelPhaseReports: { networkRuntime: [] } }), []);
	assert.deepEqual(collectNetworkRuntimeIssues(null), []);
});

test('#24430: issues collected across cycles; status default open only for real rows', () => {
	const session = { domIntelPhaseReports: { networkRuntime: [
		cycle({ issues: [issue('nr-1'), issue('nr-2', { severity: 'high' })] }),
		cycle({ issues: [issue('nr-2')] }) // same fingerprint → occurrence merge, not a duplicate row
	] } };
	const rows = collectNetworkRuntimeIssues(session);
	assert.equal(rows.length, 2);
	assert.equal(rows.find(r => r.id === 'nr-2').occurrences, 2);
	assert.ok(rows.every(r => r.status === 'open'));
	// Severity order: high first.
	assert.equal(rows[0].id, 'nr-2');
});

test('#24430: persisted statuses attach; unknown values fall back to open', () => {
	const session = {
		domIntelPhaseReports: { networkRuntime: [cycle({ issues: [issue('nr-1'), issue('nr-2')] })] },
		networkRuntimeIssueStatuses: { 'nr-1': 'fixed', 'nr-2': 'bogus-status' }
	};
	const rows = collectNetworkRuntimeIssues(session);
	assert.equal(rows.find(r => r.id === 'nr-1').status, 'fixed');
	assert.equal(rows.find(r => r.id === 'nr-2').status, 'open');
});

test('#24430: rerun cycles fold into the original issue, never list standalone', () => {
	const session = { domIntelPhaseReports: { networkRuntime: [
		cycle({ issues: [issue('nr-1')] }),
		{ ...cycle({ issues: [issue('nr-1', { detectedAt: '2026-12-12T11:00:00Z' })] }), rerunOf: { mode: 'subcategory', subcategory: 'console-error', requestedAt: '2026-12-12T10:30:00Z' }, rerunId: 'rerun-9', completedAt: '2026-12-12T10:31:00Z' }
	] } };
	const rows = collectNetworkRuntimeIssues(session);
	assert.equal(rows.length, 1); // the rerun copy never lists standalone
	assert.equal(rows[0].revalidatedAt, '2026-12-12T10:31:00Z');
	assert.equal(rows[0].rerunId, 'rerun-9');
	assert.equal(rows[0].rerunCycleStatus, 'completed');
});

test('#24430: filters narrow by severity/category/status; search matches URL/text', () => {
	const rows = [
		issue('nr-1', { severity: 'high', category: 'http-5xx-response', status: 'open', requestUrl: 'https://x/api/a', title: 'HTTP 500 x' }),
		issue('nr-2', { severity: 'low', category: 'console-error', status: 'fixed', requestUrl: 'https://x/api/b' }),
	];
	assert.equal(filterNetworkRuntimeIssues(rows, { severity: 'high' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { category: 'console-error' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { status: 'fixed' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { search: '/api/a' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { search: 'HTTP 500' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, {}).length, 2);
});

test('#24430: subcategoryOfIssue resolves from the producing cycle', () => {
	const cycles = [cycle({ subcategorySelection: ['console-error', 'cors-validation'], issues: [issue('nr-1')] })];
	assert.equal(subcategoryOfIssue(issue('nr-1'), cycles), 'console-error, cors-validation');
	assert.equal(subcategoryOfIssue(issue('nr-9'), cycles), null);
	assert.equal(subcategoryOfIssue(issue('nr-9'), []), null);
});

test('#24430: render — card only with issues; filter bar; status buttons; evidence link', () => {
	const create = mockCreate();
	const card = { children: [], append(...n) { this.children.push(...n); }, className: '' };
	// No rows → nothing rendered at all.
	appendNetworkRuntimeFindingsPanel(card, create, [], {});
	assert.equal(card.children.length, 0);

	const card2 = { children: [], append(...n) { this.children.push(...n); }, className: '' };

	const rows = collectNetworkRuntimeIssues({
		domIntelPhaseReports: { networkRuntime: [cycle({ issues: [issue('nr-1', { severity: 'high', category: 'http-5xx-response', requestUrl: 'https://x/api/a', screenshotRef: 'ART-00000001' })] })] }
	});
	const panelState = { severity: '', category: '', status: '', subcategory: '', search: '' };
	const calls = { setStatus: 0, rerender: 0 };
	appendNetworkRuntimeFindingsPanel(card2, create, rows, {
		session: { id: 'run-1' },
		panelState,
		rerender: () => { calls.rerender++; },
		setStatus: async () => { calls.setStatus++; }
	});
	assert.ok(card2.children.length >= 3, 'panel renders heading, filter bar, list');
	const flat = JSON.stringify(card2);
	assert.match(flat, /Network & Runtime findings/);
	assert.match(flat, /ART-00000001/); // evidence link path present
	assert.match(flat, /http-5xx-response/);
	// Status buttons for all four lifecycle statuses.
	assert.equal((flat.match(/Open|Fixed|Ignored|Requires Revalidation/g) ?? []).length >= 4, true);
	assert.equal(calls.rerender, 0, 'no interaction yet');
});

test('#24430: status vocabulary is the spec lifecycle (4 statuses)', () => {
	assert.deepEqual([...NETWORK_RUNTIME_ISSUE_STATUSES], ['open', 'fixed', 'ignored', 'requires_revalidation']);
});

test('#24430: regression — public module imports nothing outside public/', async () => {
	const source = await readFile(new URL('./networkRuntimeFindings.js', import.meta.url), 'utf8');
	assert.doesNotMatch(source, /from\s+'\.\.\/server\//, 'public module must not import ../server/*');
});

// --- #24927: full filter set (status code, method, resource type, browser, date) ---

const issue24927 = (id, extra = {}) => ({
	id, fingerprint: id, category: 'http-error', severity: 'high', title: `HTTP ${extra.status ?? 500} ${id}`,
	detectedAt: extra.detectedAt ?? '2026-12-12T10:00:00Z', occurrences: 1,
	status: 500, method: 'POST', resourceType: 'xhr', browser: { name: 'Microsoft Edge', version: '139' },
	requestUrl: 'https://example.test/api/save', ...extra
});

test('#24927: status-code filter matches numeric codes; absent code never matches', () => {
	const rows = [issue24927('nr-a', { status: 500 }), issue24927('nr-b', { status: 404 }), { id: 'nr-c', severity: 'low', title: 'no code' }];
	assert.equal(filterNetworkRuntimeIssues(rows, { statusCode: '500' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { statusCode: '404' }).map(r => r.id)[0], 'nr-b');
	assert.equal(filterNetworkRuntimeIssues(rows, { statusCode: '500' }).filter(r => r.id === 'nr-c').length, 0,
		'an issue without a status code hides under a set code filter');
});

test('#24927: method filter is case-insensitive exact; resource-type exact', () => {
	const rows = [issue24927('nr-a'), issue24927('nr-b', { method: 'get', resourceType: 'fetch' })];
	assert.equal(filterNetworkRuntimeIssues(rows, { method: 'post' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { method: 'GET' }).length, 1, 'case-insensitive');
	assert.equal(filterNetworkRuntimeIssues(rows, { resourceType: 'xhr' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { resourceType: 'fetch' }).length, 1);
});

test('#24927: browser filter is a substring match on browser.name', () => {
	const rows = [issue24927('nr-a'), issue24927('nr-b', { browser: { name: 'Chrome', version: '151' } })];
	assert.equal(filterNetworkRuntimeIssues(rows, { browser: 'edge' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { browser: 'Edge' }).length, 1, 'case-insensitive substring');
	assert.equal(filterNetworkRuntimeIssues(rows, { browser: 'chrome' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { browser: 'firefox' }).length, 0);
});

test('#24927: date filter matches the ISO day of detectedAt; missing/invalid dates never match', () => {
	const rows = [
		issue24927('nr-a', { detectedAt: '2026-12-12T10:00:00Z' }),
		issue24927('nr-b', { detectedAt: '2026-12-11T08:00:00Z' }),
		{ id: 'nr-c', severity: 'low', title: 'no date' }
	];
	assert.equal(filterNetworkRuntimeIssues(rows, { date: '2026-12-12' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { date: '2026-12-11' }).map(r => r.id)[0], 'nr-b');
	assert.equal(filterNetworkRuntimeIssues(rows, { date: '2026-12-13' }).length, 0);
	assert.equal(filterNetworkRuntimeIssues(rows, { date: '2026-12-12' }).filter(r => r.id === 'nr-c').length, 0);
});

test('#24927: combined facets AND together', () => {
	const rows = [
		issue24927('nr-a', { status: 500, method: 'POST' }),
		issue24927('nr-b', { status: 500, method: 'GET' }),
		issue24927('nr-c', { status: 404, method: 'POST' })
	];
	assert.equal(filterNetworkRuntimeIssues(rows, { statusCode: '500', method: 'POST' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { statusCode: '404' }).length, 1);
	assert.equal(filterNetworkRuntimeIssues(rows, { statusCode: '500' }).length, 2);
});

// --- #24927: facet choices + rerun request builder ---

test('#24927: networkRuntimeFacetChoices derives deduped real values only', () => {
	const rows = [
		issue24927('nr-a', { status: 500, method: 'POST', resourceType: 'xhr', browser: { name: 'Microsoft Edge' } }),
		issue24927('nr-b', { status: 500, method: 'GET', resourceType: 'xhr' }),
		issue24927('nr-c', { status: 404, method: 'POST', resourceType: 'script' }),
		{ id: 'nr-d', severity: 'low', title: 'sparse' }
	];
	const choices = networkRuntimeFacetChoices(rows);
	assert.deepEqual(choices.statusCode, ['404', '500'], 'numeric sort, deduped');
	assert.deepEqual(choices.method, ['GET', 'POST']);
	assert.deepEqual(choices.resourceType, ['script', 'xhr']);
	assert.deepEqual(choices.browser, ['Microsoft Edge'], 'sparse rows contribute nothing');
});

test('#24927: buildNetworkRuntimeRerunRequest — subcategory wins (with targetUrl), request mode for GET/HEAD, null otherwise', () => {
	assert.deepEqual(buildNetworkRuntimeRerunRequest({ subcategory: 'api-validation', requestUrl: 'https://x.test/a' }, { targetUrl: 'https://example.test/' }),
		{ mode: 'subcategory', subcategory: 'api-validation', targetUrl: 'https://example.test/' }, 'subcategory takes precedence (server requires targetUrl)');
	assert.equal(buildNetworkRuntimeRerunRequest({ subcategory: 'api-validation' }, {}), null,
		'subcategory without a recorded session targetUrl → not revalidatable (server would 422)');
	assert.deepEqual(buildNetworkRuntimeRerunRequest({ method: 'get', requestUrl: 'https://x.test/a?b=1' }, {}),
		{ mode: 'request', method: 'GET', requestUrl: 'https://x.test/a?b=1' }, 'query stripped server-side');
	assert.deepEqual(buildNetworkRuntimeRerunRequest({ method: 'HEAD', requestUrl: 'https://x.test/a' }, {}),
		{ mode: 'request', method: 'HEAD', requestUrl: 'https://x.test/a' });
	assert.equal(buildNetworkRuntimeRerunRequest({ method: 'POST', requestUrl: 'https://x.test/a' }, {}), null,
		'payload-bearing methods are not revalidatable');
	assert.equal(buildNetworkRuntimeRerunRequest({ method: 'GET' }, {}), null, 'no URL → null');
	assert.equal(buildNetworkRuntimeRerunRequest(null, {}), null);
});

// --- #24927: render — rerun button + correlation meta rows ---

test('#24927: render — rerun button appears only when onRerun + revalidatable', () => {
	const rows = [
		issue24927('nr-a', { subcategory: 'api-validation' }),
		{ id: 'nr-b', severity: 'low', title: 'no subcat, no request' }
	];
	let card = { children: [], append(...n) { this.children.push(...n); } };
	appendNetworkRuntimeFindingsPanel(card, mockCreate(), rows, { session: { id: 's1' }, rerender() {} });
	let flat = JSON.stringify(card.children);
	assert.equal(flat.includes('Rerun this test'), false, 'no onRerun hook → no button');

	card = { children: [], append(...n) { this.children.push(...n); } };
	appendNetworkRuntimeFindingsPanel(card, mockCreate(), rows, {
		session: { id: 's1', targetUrl: 'https://example.test/' }, rerender() {}, setStatus: () => {},
		onRerun: () => {}
	});
	flat = JSON.stringify(card.children);
	assert.ok(flat.includes('Rerun this test'), 'revalidatable issue with onRerun gets the button');
	// The un-revalidatable row ('nr-b') has no button — count occurrences.
	const buttons = JSON.stringify(card.children).match(/Rerun this test/g) ?? [];
	assert.equal(buttons.length, 1, 'only the revalidatable row carries the button');

	// No recorded targetUrl → subcategory reruns hide the button (server
	// requires targetUrl; honest hide beats a guaranteed 422).
	card = { children: [], append(...n) { this.children.push(...n); } };
	appendNetworkRuntimeFindingsPanel(card, mockCreate(), rows, {
		session: { id: 's1' }, rerender() {}, setStatus: () => {},
		onRerun: () => {}
	});
	assert.equal(JSON.stringify(card.children).includes('Rerun this test'), false, 'no session targetUrl → no button');
});

test('#24927: render — correlation label and related findings appear as meta rows', () => {
	const rows = [issue24927('nr-a', {
		correlation: 'verified',
		relatedFindings: [{ findingId: 'f-dom-1', relationship: 'verified', title: 'Save fails', category: 'functional' }]
	})];
	const card = { children: [], append(...n) { this.children.push(...n); } };
	appendNetworkRuntimeFindingsPanel(card, mockCreate(), rows, { session: { id: 's1' }, rerender() {} });
	const flat = JSON.stringify(card.children);
	assert.ok(flat.includes('Correlation'), 'correlation label rendered');
	assert.ok(flat.includes('verified'), 'label value rendered');
	assert.ok(flat.includes('f-dom-1'), 'related finding id rendered');
	assert.ok(flat.includes('Related finding'), 'related findings row rendered');
});
