/**
 * #24927 — Phase 10.4: dashboard wiring for the networkRuntime rerun
 * button and the extended filter state.
 *
 * Static contract tests (the app.js hook is DOM-bound; the pure logic is
 * duplicated in networkRuntimeFindings.test.js — buildNetworkRuntimeRerunRequest).
 * These verify the wiring surfaces exist and the shapes line up:
 *  1. app.js defines onNetworkRuntimeRerun and POSTs the rerun route with
 *     the same body shapes the API normalizes (subcategory / request).
 *  2. app.js folds the response (re-fetch session, fall back to the local
 *     report fold) — the SSE 'network-runtime-report' pattern.
 *  3. qaEvidenceView passes onRerun into the findings panel and seeds the
 *     full filter state (statusCode/method/resourceType/browser/date).
 *  4. The panel filter bar renders the new facet selects + date input.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const view = readFileSync(new URL('./qaEvidenceView.js', import.meta.url), 'utf8');
const findings = readFileSync(new URL('./networkRuntimeFindings.js', import.meta.url), 'utf8');

test('#24927: app.js exposes onNetworkRuntimeRerun and POSTs the rerun route', () => {
	assert.match(app, /onNetworkRuntimeRerun: async issue =>/, 'hook defined');
	assert.match(app, /\/network-runtime\/rerun/, 'the rerun endpoint is called');
	assert.match(app, /mode: 'subcategory'/, 'subcategory body shape');
	assert.match(app, /mode: 'request', method/, 'request body shape (GET/HEAD only)');
});

test('#24927: app.js folds the rerun response honestly (refreshed session first, local fold fallback)', () => {
	const hookStart = app.indexOf('onNetworkRuntimeRerun: async issue =>');
	assert.ok(hookStart > 0, 'hook located');
	const hook = app.slice(hookStart, app.indexOf('\n\treturn result;\n});', hookStart));
	assert.match(hook, /state\.session\?\.targetUrl/, 'subcategory reruns carry the run\u2019s recorded targetUrl (server contract)');
	assert.match(hook, /api\(`\/sessions\/\$\{encodeURIComponent\(sessionId\)\}`\)/, 're-fetches the refreshed session');
	assert.match(hook, /network-runtime-report/, 'falls back to the local SSE-style fold');
	assert.match(hook, /This issue cannot be revalidated/, 'honest refusal for un-revalidatable issues');
	assert.match(hook, /no recorded target URL/, 'honest refusal when the run lost its target URL');
});

test('#24927: qaEvidenceView passes onRerun to the panel and seeds the full filter state', () => {
	assert.match(view, /onNetworkRuntimeRerun \? issue => onNetworkRuntimeRerun\(issue\)/, 'onRerun threaded into the panel');
	assert.match(view, /onNetworkRuntimeRerun,/, 'present() receives the hook');
	assert.match(view, /statusCode: '', method: '', resourceType: '', browser: '', date: '', search: ''/, 'full filter state seeded');
});

test('#24927: the panel renders the five new facets (selects + date input)', () => {
	assert.match(findings, /addSelect\('statusCode', 'status code',/, 'status-code select');
	assert.match(findings, /addSelect\('method', 'method',/, 'method select');
	assert.match(findings, /addSelect\('resourceType', 'resource type',/, 'resource-type select');
	assert.match(findings, /addSelect\('browser', 'browser',/, 'browser select');
	assert.match(findings, /input\.type = 'date'/, 'date input bounded by real dates');
});
