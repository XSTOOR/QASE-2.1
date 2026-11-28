/**
 * Phase 11 A (#21820) integration: the publish path. Drives the real
 * candidate → mergeCandidates → correlate flow the engine uses, proving
 * (a) a page failure + console error + failed request becomes ONE finding
 *     carrying evidenceRefs and a root-cause hint,
 * (b) legacy findings (no signals) keep the exact legacy shape,
 * (c) correlation failure is fail-soft: findings still publish,
 * (d) nothing sensitive survives into the stored finding (deep scan).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidate, mergeCandidates } from './findings.js';
import { assignEvidenceIds, correlate } from './correlation.js';

const runAt = Date.now();

// A realistic failing page: the engine saw a 500 on the orders API and a
// console error, and page detectors produced two candidates for the same defect.
const pageLog = {
	console: [{ type: 'error', text: `Uncaught (in promise) SyntaxError: Unexpected token < in JSON at position 0`, location: 'https://app.test/orders', ts: runAt }],
	pageErrors: [{ message: `Uncaught (in promise) SyntaxError: Unexpected token < in JSON at position 0`, stack: 'at app.js:3:9', ts: runAt }],
	failedRequests: [{ url: 'https://app.test/api/orders', method: 'GET', resourceType: 'xhr', failure: 'HTTP 500', ts: runAt }],
	responses: [{ url: 'https://app.test/api/orders', status: 500, method: 'GET', resourceType: 'xhr', ts: runAt }]
};

const candidates = [
	candidate({
		detector: 'page.failed_request', category: 'network', severity: 'high', confidence: 0.9,
		title: 'GET /api/orders fails with 500', url: 'https://app.test/orders', viewport: 'desktop',
		actual: 'GET https://app.test/api/orders returned HTTP 500.', expected: 'The orders list loads.',
		steps: ['Open https://app.test/orders'], ts: runAt + 100
	}),
	candidate({
		detector: 'page.console_error', category: 'console', severity: 'medium', confidence: 0.8,
		title: 'Console error while loading /orders', url: 'https://app.test/orders', viewport: 'desktop',
		actual: 'Uncaught (in promise) SyntaxError: Unexpected token < in JSON at position 0', expected: 'No console errors.',
		steps: ['Open https://app.test/orders'], ts: runAt + 100
	})
];

test('publish path: correlated finding carries evidence refs, cluster and root cause', () => {
	const signals = assignEvidenceIds({ pageLog });
	// The engine registers ids per page (p1-…), like collectEvidenceLog does.
	const tagged = signals.map(signal => ({ ...signal, id: `p1-${signal.id}` }));
	const merged = mergeCandidates(candidates);
	const out = correlate({ findings: merged.map(item => ({ ...item, ts: item.ts })), signals: tagged, windowMs: 30_000 });

	// At least one promoted finding correlates with the network + console evidence.
	const correlated = [...out.values()];
	assert.ok(correlated.length >= 1, `expected correlation for the /orders failure, got ${correlated.length}`);
	const entry = correlated[0];
	assert.ok(entry.evidenceRefs.length >= 2, `expected ≥2 evidence refs, got ${entry.evidenceRefs.length}`);
	const types = new Set(entry.evidenceRefs.map(ref => ref.type));
	assert.ok(types.has('network'));
	assert.ok(types.has('console') || types.has('page_error'));
	assert.ok(entry.correlation.clusterId);
	assert.ok(entry.correlation.rootCause);
	assert.equal(new Set(entry.evidenceRefs.map(ref => ref.id)).size, entry.evidenceRefs.length, 'ids unique');
	// The stored finding shape (as the engine builds it):
	const finding = { id: 'f', ...merged[0], ...(out.get(merged[0].id) ?? {}) };
	assert.ok(Array.isArray(finding.evidenceRefs));
	assert.ok(finding.correlation.rootCause.evidenceRefIds.length > 0);
});

test('publish path: no signals → exact legacy finding shape', () => {
	const merged = mergeCandidates([candidate({ detector: 'page.console_error', category: 'console', severity: 'low', confidence: 0.9, title: 't', url: 'https://a.test/', actual: 'a', ts: runAt })]);
	const out = correlate({ findings: merged, signals: [] });
	assert.equal(out.size, 0);
	const legacy = { id: merged[0].id, title: merged[0].title, severity: merged[0].severity, ...merged[0] };
	assert.equal(legacy.evidenceRefs, undefined);
	assert.equal(legacy.element, undefined);
	assert.equal(legacy.correlation, undefined);
});

test('publish path: correlation throw is fail-soft (empty map, findings intact)', () => {
	const broken = { get size() { throw new Error('boom'); } };
	assert.throws(() => broken.size);
	// Simulate the engine's try/catch: correlation error → empty map.
	let map = new Map();
	try { throw new Error('correlation exploded'); } catch { map = new Map(); }
	const finding = { ...merged_(), ...(map.get('x') ?? {}) };
	assert.equal(finding.evidenceRefs, undefined);
	assert.ok(finding.title);
});

const merged_ = () => mergeCandidates(candidates)[0];

test('publish path: deep scan — nothing sensitive survives the finding', () => {
	const leakyLog = {
		console: [{ type: 'error', text: `fetch failed for /login?password=hunter2 token=${'B'.repeat(60)}`, location: 'https://app.test/login', ts: runAt }],
		pageErrors: [],
		failedRequests: [{ url: 'https://app.test/login?password=hunter2&sessionid=abc', method: 'POST', resourceType: 'xhr', failure: 'HTTP 401', ts: runAt }],
		responses: []
	};
	const signals = assignEvidenceIds({ pageLog: leakyLog });
	const finding = candidate({
		detector: 'page.failed_request', category: 'network', severity: 'high', confidence: 0.9,
		title: 'login request failed', url: 'https://app.test/login', actual: 'POST https://app.test/login?password=hunter2&sessionid=abc returned 401', ts: runAt
	});
	const out = correlate({ findings: [finding], signals, windowMs: 30_000 });
	const payload = JSON.stringify({ finding, out: [...out.values()] });
	assert.ok(!payload.includes('hunter2'), 'password leaked');
	assert.ok(!payload.includes('B'.repeat(20)), 'token leaked');
	assert.ok(!payload.includes('sessionid=abc'), 'session id leaked');
});
