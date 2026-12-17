import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	ISSUE_CATEGORIES,
	ISSUE_CATEGORY_LABELS,
	classifyRuntimeRecord,
	severityOf,
	buildIssueRecord,
	classifyIssues,
} from './issueClassifier.js';

test('#24358/#24928: the spec §12 vocabulary is complete and labeled (23 categories)', () => {
	assert.equal(ISSUE_CATEGORIES.length, 23);
	for (const category of ISSUE_CATEGORIES) assert.ok(ISSUE_CATEGORY_LABELS[category], `label for ${category}`);
});

test('#24358: cancelled/aborted requests are never defects', () => {
	assert.equal(classifyRuntimeRecord({ kind: 'failedRequest', aborted: true, url: 'https://x/a' }).category, null);
	assert.match(classifyRuntimeRecord({ kind: 'failedRequest', aborted: true }).reason, /intentionally cancelled/);
	assert.equal(classifyRuntimeRecord({ kind: 'failedRequest', failure: 'Request was cancelled' }).category, null);
});

test('#24358: intentional 401/403 never auto-defect, never Critical', () => {
	const r401 = classifyRuntimeRecord({ kind: 'response', status: 401 });
	assert.equal(r401.category, null);
	assert.match(r401.reason, /auth-gated/);
	const r403 = classifyRuntimeRecord({ kind: 'response', status: 403 });
	assert.equal(r403.category, null);
});

test('#24358: 5xx maps to HTTP 5xx Response with impact-based severity — never Critical', () => {
	const r = classifyRuntimeRecord({ kind: 'response', status: 500 });
	assert.equal(r.category, 'http-5xx-response');
	assert.equal(r.severity, 'medium');
	const r503 = classifyRuntimeRecord({ kind: 'response', status: 503 });
	assert.equal(r503.severity, 'high'); // availability impact
	assert.notEqual(severityOf({ category: 'http-5xx-response', status: 500 }), 'critical');
});

test('#24358: failure text maps to DNS/connection/TLS/timeout classes', () => {
	assert.equal(classifyRuntimeRecord({ kind: 'failedRequest', failure: 'net::ERR_NAME_NOT_RESOLVED' }).category, 'network-connection-failure');
	assert.equal(classifyRuntimeRecord({ kind: 'failedRequest', failure: 'net::ERR_CONNECTION_REFUSED' }).category, 'network-connection-failure');
	assert.equal(classifyRuntimeRecord({ kind: 'failedRequest', failure: 'net::ERR_CERT_AUTHORITY_INVALID' }).category, 'network-connection-failure');
	assert.equal(classifyRuntimeRecord({ kind: 'failedRequest', failure: 'Request timed out' }).category, 'request-timeout');
});

test('#24358: resource failures map to JS/CSS/image/font categories', () => {
	assert.equal(classifyRuntimeRecord({ kind: 'failedRequest', resourceType: 'script', failure: 'net::ERR_FAILED' }).category, 'javascript-resource-failure');
	assert.equal(classifyRuntimeRecord({ kind: 'failedRequest', resourceType: 'stylesheet', failure: 'net::ERR_FAILED' }).category, 'css-resource-failure');
	assert.equal(classifyRuntimeRecord({ kind: 'failedRequest', resourceType: 'font', failure: 'net::ERR_FAILED' }).category, 'font-resource-failure');
});

test('#24358: severityOf: Critical only for verifiable essential-functionality loss', () => {
	assert.equal(severityOf({ category: 'page-crash' }), 'critical');
	assert.equal(severityOf({ pageCrash: true }), 'critical');
	assert.equal(severityOf({ category: 'http-5xx-response', status: 500 }), 'medium');
	assert.equal(severityOf({ category: 'websocket-connection-failure' }), 'high');
	assert.equal(severityOf({ category: 'console-error' }), 'low');
	assert.equal(severityOf({ category: 'duplicate-network-request' }), 'low');
});

test('#24358: buildIssueRecord produces the full §12 field set, capped and masked-safe', () => {
	const issue = buildIssueRecord({
		classification: { category: 'http-5xx-response', severity: 'medium' },
		context: {
			url: 'https://example.test/api/orders', method: 'POST', status: 502, resourceType: 'fetch',
			failure: 'net::ERR_FAILED', errorType: null, source: 'https://example.test/app.js', line: 42,
			requestId: 'req-9', interactionId: 'int-3', pageUrl: 'https://example.test/checkout',
			browserName: 'Microsoft Edge', browserVersion: '131.0.2903.86', detectedAt: 1700000000000,
			durationMs: 1200, expected: 'Order submits', actual: '502 from the orders API',
			screenshotRef: 'ART-123',
		},
	});
	assert.match(issue.id, /^nr-/);
	assert.match(issue.title, /^HTTP 5xx Response:/);
	assert.equal(issue.browser.name, 'Microsoft Edge');
	assert.equal(issue.browser.version, '131.0.2903.86');
	assert.equal(issue.status, 502);
	assert.equal(issue.line, 42);
	assert.equal(issue.relatedRequestId, 'req-9');
	assert.equal(issue.relatedInteractionId, 'int-3');
	assert.equal(issue.executionDurationMs, 1200);
	assert.equal(issue.severity, 'medium');
	assert.equal(issue.screenshotRef, 'ART-123');
	assert.ok(issue.remediation);
	assert.ok(issue.fingerprint.length === 24);
	assert.equal(issue.occurrences, 1);
});

test('#24358: classifyIssues merges duplicate fingerprints with occurrence counts', () => {
	const report = {
		records: [
			{ kind: 'response', status: 500, url: 'https://x.test/api/a', method: 'GET' },
			{ kind: 'response', status: 500, url: 'https://x.test/api/a', method: 'GET' },
			{ kind: 'response', status: 500, url: 'https://x.test/api/a', method: 'GET' },
		],
		websockets: { findings: [{ kind: 'websocket-connection-failure', severity: 'high', message: 'ws fail', evidence: { url: 'wss://x.test/ws' } }] },
		streaming: { findings: [] },
		apiValidation: { findings: [] },
		resourceSizes: { findings: [] },
		pageUrl: 'https://x.test/home',
	};
	const issues = classifyIssues(report);
	assert.equal(issues.length, 2, `one 5xx issue (merged) + one websocket issue (got ${issues.length}: ${issues.map(i => i.category)})`);
	const fiveHundred = issues.find(i => i.category === 'http-5xx-response');
	assert.equal(fiveHundred.occurrences, 3);
	const ws = issues.find(i => i.category === 'websocket-connection-failure');
	assert.equal(ws.severity, 'high');
	assert.equal(ws.occurrences, 1);
});

test('#24358: classifyIssues skips intentional 401 and aborted requests entirely', () => {
	const issues = classifyIssues({
		records: [
			{ kind: 'response', status: 401, url: 'https://x.test/api/protected', method: 'GET' },
			{ kind: 'failedRequest', aborted: true, url: 'https://x.test/api/cancelled', method: 'GET' },
		],
	});
	assert.equal(issues.length, 0);
});

test('#24358: classifyIssues maps analyses from every monitor layer', () => {
	const issues = classifyIssues({
		records: [],
		websockets: { findings: [{ kind: 'websocket-connection-failure', severity: 'high', message: 'x', evidence: { url: 'wss://x/ws' } }] },
		streaming: { findings: [{ kind: 'streaming-failure', severity: 'high', message: 'sse 500', evidence: { url: 'https://x/sse', status: 500 } }] },
		apiValidation: { findings: [{ kind: 'api-response-failure', severity: 'high', message: 'bad', evidence: { urlPath: '/api/users', status: 500 } }] },
		resourceSizes: { findings: [
			{ category: 'slow-resource', severity: 'info', message: 'slow', evidence: { url: 'https://x/big.js' } },
			{ category: 'duplicate-download', severity: 'warning', message: 'dup', evidence: { url: 'https://x/dup.js' } },
			{ category: 'cache-hit', severity: 'info', message: 'cached', evidence: { url: 'https://x/c.js' } },
		] },
	});
	const cats = issues.map(i => i.category);
	assert.ok(cats.includes('websocket-connection-failure'));
	assert.ok(cats.includes('streaming-failure'));
	assert.ok(cats.includes('api-response-failure'));
	assert.ok(cats.includes('slow-resource-loading'));
	assert.ok(cats.includes('duplicate-network-request'));
	assert.ok(!cats.includes('resource-size'), 'cache-hit/large informational findings produce no issue');
});

test('#24358: REAL pipeline kinds classify correctly (collector/engine/inPageCollector shapes)', () => {
	// Collector kinds (server/runtime/collector.js).
	assert.equal(classifyRuntimeRecord({ kind: 'console-error', message: 'Auth failed' }).category, 'console-error');
	assert.equal(classifyRuntimeRecord({ kind: 'console-warning', message: 'dep' }).category, null);
	assert.equal(classifyRuntimeRecord({ kind: 'runtime-exception', errorType: 'TypeError', message: 'x undefined' }).category, 'uncaught-js-exception');
	assert.equal(classifyRuntimeRecord({ kind: 'unhandled-rejection', message: 'Promise rejected' }).category, 'unhandled-promise-rejection');
	assert.equal(classifyRuntimeRecord({ kind: 'aborted-request', url: 'https://x/a' }).category, null);
	assert.equal(classifyRuntimeRecord({ kind: 'request-failed', failure: 'net::ERR_NAME_NOT_RESOLVED' }).category, 'network-connection-failure');
	// Engine kinds (server/runtime/engine.js).
	assert.equal(classifyRuntimeRecord({ kind: 'response-failure', status: 500 }).category, 'http-5xx-response');
	assert.equal(classifyRuntimeRecord({ kind: 'response-failure', status: 404 }).category, 'http-4xx-response');
	assert.equal(classifyRuntimeRecord({ kind: 'response-failure', status: 401 }).category, null);
	assert.equal(classifyRuntimeRecord({ kind: 'navigation-failure', text: 'net::ERR_CONNECTION_REFUSED' }).category, 'network-connection-failure');
	// Security channel kinds (inPageCollector + securityClasses).
	assert.equal(classifyRuntimeRecord({ kind: 'mixed-content', state: 'loaded' }).category, 'mixed-content');
	assert.equal(classifyRuntimeRecord({ kind: 'cors-observation' }).category, 'cors-failure');
	assert.equal(classifyRuntimeRecord({ class: 'mixed-content', state: 'blocked' }).category, 'mixed-content');
	assert.equal(classifyRuntimeRecord({ class: 'cors-observation' }).category, 'cors-failure');
	// console-error records carry message as failure text — never unclassified.
	const issue = classifyIssues({ records: [{ kind: 'console-error', message: 'boom', url: 'https://x.test/x' }] });
	assert.equal(issue.length, 1);
	assert.equal(issue[0].category, 'console-error');
	assert.ok(issue[0].actual?.includes('boom'));
});

test('#24358: security observations feed mixed-content and cors-failure issues', () => {
	const issues = classifyIssues({
		records: [],
		security: { observations: [
			{ kind: 'mixed-content', url: 'http://insecure.example/pixel.png', state: 'loaded', ts: 1700000000000, evidence: 'insecure subresource loaded' },
			{ class: 'cors-observation', url: 'https://api.other.test/v1', state: 'observed', ts: 1700000000000, evidence: 'cross-origin fetch refused' },
		] },
	});
	const cats = issues.map(i => i.category);
	assert.ok(cats.includes('mixed-content'));
	assert.ok(cats.includes('cors-failure'));
	assert.equal(issues.find(i => i.category === 'mixed-content').detectedAt, new Date(1700000000000).toISOString());
});

test('#24358: detectedAt uses the record detection timestamp, not classify time', () => {
	const recordTs = 1670000000000; // 2022-12-02
	const issues = classifyIssues({ records: [{ kind: 'response-failure', status: 500, url: 'https://x/a', ts: recordTs }] });
	assert.equal(issues[0].detectedAt, new Date(recordTs).toISOString());
});

test('#24358: mixed content maps with active/passive severity split', () => {
	assert.equal(classifyRuntimeRecord({ violationType: 'mixed-content', blocked: false }).category, 'mixed-content');
	assert.equal(severityOf({ category: 'mixed-content', active: true }), 'high');
	assert.equal(severityOf({ category: 'mixed-content', active: false }), 'medium');
});

// --- #24924: correlation wiring into issue records ---

test('#24924: correlated issues carry relatedInteractionId, correlation label, and DOM-finding links', () => {
	const issues = classifyIssues({
		records: [
			// Failing API request correlated with a form interaction failure.
			{ kind: 'response-failure', status: 500, url: 'https://x.test/api/save', method: 'POST', ts: 1000, informational: false },
		],
		correlations: [
			{
				kind: 'no-dom-update-after-response', ts: 1000, url: 'https://x.test/api/save', status: 500,
				interactionId: 'i3-ev-7', selector: '#save-btn', action: 'click', failed: true, confidence: 'high',
			},
		],
		relatedFindings: [
			{ findingId: 'f-abc-123', category: 'functional', title: 'Save button does nothing', url: 'https://x.test/api/save', relationship: 'verified', reason: 'the finding URL matches a correlated failed request URL' },
		],
	});
	assert.equal(issues.length, 1, `one issue (got ${issues.length})`);
	const issue = issues[0];
	assert.equal(issue.category, 'http-5xx-response');
	assert.equal(issue.relatedInteractionId, 'i3-ev-7', 'the correlation interaction id rides the issue');
	assert.equal(issue.correlation, 'verified', 'high-confidence correlation → verified label');
	assert.ok(issue.relatedFindings?.length === 1, 'DOM-finding link rides the issue');
	assert.equal(issue.relatedFindings[0].findingId, 'f-abc-123');
	assert.equal(issue.relatedFindings[0].relationship, 'verified');
});

test('#24924: medium-confidence correlation is labeled probable, never verified', () => {
	const issues = classifyIssues({
		records: [{ kind: 'response-failure', status: 500, url: 'https://x.test/api/a', method: 'GET', ts: 1000, informational: false }],
		correlations: [{ kind: 'error-request', ts: 1100, url: 'https://x.test/api/a', status: 500, failed: true, confidence: 'medium' }],
	});
	assert.equal(issues.length, 1);
	assert.equal(issues[0].correlation, 'probable', 'temporal-only correlation never reaches verified');
	assert.equal(issues[0].relatedFindings, undefined, 'no fabricated finding links');
});

test('#24924: uncorrelated records produce issues with no correlation fields (honest absence)', () => {
	const issues = classifyIssues({
		records: [{ kind: 'response-failure', status: 500, url: 'https://x.test/api/a', method: 'GET', ts: 1000, informational: false }],
	});
	assert.equal(issues.length, 1);
	assert.equal(issues[0].correlation, undefined);
	assert.equal(issues[0].relatedInteractionId, undefined);
	assert.equal(issues[0].relatedFindings, undefined);
});

test('#24924: buildIssueRecord caps and sanitizes relatedFindings (≤10, masked fields)', () => {
	const links = Array.from({ length: 15 }, (_, i) => ({
		findingId: `f-${i}`, category: 'functional', title: 'x'.repeat(400),
		url: 'https://x.test/a', relationship: 'verified',
	}));
	const issue = buildIssueRecord({
		classification: { category: 'http-5xx-response', severity: 'medium' },
		context: { url: 'https://x.test/api/a', status: 500, relatedFindings: links },
	});
	assert.ok(issue.relatedFindings.length === 10, 'capped at 10 links');
	assert.ok(issue.relatedFindings.every(l => l.title.length <= 180), 'titles capped');
	assert.ok(issue.relatedFindings.every(l => l.relationship === 'verified' || l.relationship === 'probable'), 'relationship vocabulary is closed');
});

test('#24924: unrelated DOM findings are never linked (no timestamp-only causation)', () => {
	const issues = classifyIssues({
		records: [{ kind: 'response-failure', status: 500, url: 'https://x.test/api/save', method: 'POST', ts: 1000, informational: false }],
		correlations: [{ kind: 'error-request', ts: 1100, url: 'https://x.test/api/save', status: 500, failed: true, confidence: 'medium' }],
		// A DOM finding on a DIFFERENT URL — must not be linked.
		relatedFindings: [{ findingId: 'f-other', category: 'layout', title: 'Unrelated layout bug', url: 'https://x.test/api/other', relationship: 'verified' }],
	});
	assert.equal(issues.length, 1);
	assert.equal(issues[0].relatedFindings, undefined, 'finding on a different URL is not attached to this issue');
});

// --- #24928: media/worker/manifest/favicon resource family (23rd category) ---

test('#24928: media resource failures classify to media-resource-failure', () => {
	for (const resourceType of ['media', 'manifest', 'favicon', 'worker', 'shared-worker', 'serviceworker', 'eventsource']) {
		const model = classifyRuntimeRecord({ kind: 'request-failed', resourceType, failure: 'net::ERR_FAILED' });
		assert.equal(model.category, 'media-resource-failure', `resourceType ${resourceType} maps to the 23rd family`);
		assert.equal(model.severity, 'medium');
	}
});

test('#24928: ISSUE_CATEGORIES reaches the prompt\u2019s 23 with unique ids + labels', () => {
	assert.equal(ISSUE_CATEGORIES.length, 23, 'the 23rd category family is registered');
	assert.equal(new Set(ISSUE_CATEGORIES).size, 23);
	for (const category of ISSUE_CATEGORIES) {
		assert.ok(ISSUE_CATEGORY_LABELS[category], `label present for ${category}`);
	}
	assert.equal(ISSUE_CATEGORY_LABELS['media-resource-failure'], 'Media Resource Failure');
	assert.equal(severityOf({ category: 'media-resource-failure' }), 'medium');
});

test('#24928: media-resource-failure has remediation guidance', () => {
	const classification = classifyRuntimeRecord({ kind: 'request-failed', resourceType: 'media', failure: 'net::ERR_FAILED' });
	const issue = buildIssueRecord({ classification, context: { url: 'https://example.test/video.mp4' } });
	assert.equal(issue.category, 'media-resource-failure');
	assert.ok(issue.remediation, 'the issue record carries remediation for the new family');
	assert.match(String(issue.remediation), /media|manifest|worker|favicon/i);
});

test('#24928: unknown resource types still fall through honestly (never invented categories)', () => {
	const model = classifyRuntimeRecord({ kind: 'request-failed', resourceType: 'hologram', failure: 'net::ERR_FAILED' });
	assert.equal(model.category, 'failed-http-request', 'unknown type → generic bucket, never fabricated');
});
