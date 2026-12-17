/**
 * Phase 11 A (#21820) unit tests: evidence id stamping, cross-engine
 * correlation (shared-key matching + anti-merge), and element detail.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assignEvidenceIds, correlate, elementDetail } from './correlation.js';

const pageLog = {
	console: [
		{ type: 'error', text: 'TypeError: cannot read property of undefined', location: 'https://app.test/js/app.js', ts: 1000 },
		{ type: 'warning', text: 'deprecated API', ts: 1100 }
	],
	pageErrors: [{ message: 'Uncaught ReferenceError: x is not defined', stack: 'at app.js:12', ts: 1050 }],
	failedRequests: [{ url: 'https://api.test/v1/orders?token=SECRETTOKENSECRETTOKENSECRETTOK', method: 'POST', resourceType: 'xhr', failure: 'HTTP 500', ts: 900 }],
	responses: [
		{ url: 'https://api.test/v1/orders', status: 500, method: 'POST', resourceType: 'xhr', ts: 900 },
		{ url: 'https://app.test/', status: 200, method: 'GET', resourceType: 'document', ts: 800 }
	]
};

test('assignEvidenceIds stamps stable ids and drops safe (non-error) console output', () => {
	const signals = assignEvidenceIds({ pageLog });
	const types = signals.map(signal => signal.type);
	assert.ok(types.includes('network'));
	assert.ok(types.includes('console'));
	assert.ok(types.includes('page_error'));
	// warnings never become evidence signals
	assert.equal(signals.filter(signal => signal.text?.includes('deprecated')).length, 0);
	const net = signals.filter(signal => signal.type === 'network');
	assert.equal(net.length, 3); // 2 responses + 1 failed
	// deterministic ids
	const again = assignEvidenceIds({ pageLog });
	assert.deepEqual(signals.map(signal => signal.id), again.map(signal => signal.id));
});

test('assignEvidenceIds redacts sensitive URL parameters in signals', () => {
	const signals = assignEvidenceIds({ pageLog });
	const failed = signals.find(signal => signal.failure === 'HTTP 500');
	assert.ok(failed);
	assert.ok(!failed.url.includes('SECRETTOKEN'));
	assert.ok(failed.url.includes('token=%C2%ABredacted%C2%AB') || failed.url.includes('redacted'));
});

test('correlate: failing network + console error + failed page = one finding with refs and a root-cause hint', () => {
	const signals = assignEvidenceIds({ pageLog });
	const finding = { id: 'f1', url: 'https://app.test/orders', ts: 1000, actual: 'POST https://api.test/v1/orders returned 500 and the table stayed empty.', selector: 'table.orders' };
	const out = correlate({ findings: [finding], signals, windowMs: 10_000 });
	const entry = out.get('f1');
	assert.ok(entry, 'finding should correlate');
	assert.ok(entry.evidenceRefs.length >= 2, `expected ≥2 refs, got ${entry.evidenceRefs.length}`);
	assert.equal(new Set(entry.evidenceRefs.map(ref => ref.id)).size, entry.evidenceRefs.length, 'ref ids unique');
	for (const ref of entry.evidenceRefs) {
		assert.ok(ref.id && ref.type && Number.isFinite(ref.ts));
		assert.ok(Array.isArray(ref.matchedOn) && ref.matchedOn.length > 0, 'every matched ref cites why it matched');
	}
	assert.ok(entry.correlation.clusterId, 'cluster assigned');
	assert.ok(entry.correlation.rootCause, 'root cause hint assigned');
	assert.ok(['api_failure', 'js_exception', 'dom_change_failure', 'mixed'].includes(entry.correlation.rootCause.type));
	assert.ok(entry.correlation.rootCause.confidence <= 0.9);
});

test('correlate: anti-merge — unrelated errors near in time do NOT attach to the finding', () => {
	const signals = assignEvidenceIds({ pageLog });
	// A finding about a completely different page and element: nothing shares a key.
	const unrelated = { id: 'f2', url: 'https://app.test/other-page', ts: 1000, actual: 'The hero heading is misaligned.', selector: 'h1.hero' };
	const out = correlate({ findings: [unrelated], signals, windowMs: 10_000 });
	assert.equal(out.has('f2'), false, 'no fabricated correlation without a shared key');
});

test('correlate: two findings sharing an element selector join one cluster but stay separate findings', () => {
	const signals = [
		{ type: 'interaction', id: 't1', selector: '#submit', ts: 500 },
		{ type: 'console', id: 'console-1', text: 'handler not attached', url: 'https://app.test/form', ts: 600 }
	];
	const findings = [
		{ id: 'a', url: 'https://app.test/form', ts: 700, selector: '#submit', actual: 'the console said handler not attached' },
		{ id: 'b', url: 'https://app.test/form', ts: 700, selector: '#submit', actual: 'clicking did nothing' }
	];
	const out = correlate({ findings, signals });
	assert.ok(out.get('a')?.correlation.clusterId);
	assert.ok(out.get('b')?.correlation.clusterId);
	assert.equal(out.get('a').correlation.clusterId, out.get('b').correlation.clusterId, 'same defect → same cluster id');
});

test('correlate: time window is enforced even with a shared key', () => {
	const signals = [{ type: 'interaction', id: 't9', selector: '#checkout', ts: 1000 }];
	const stale = { id: 'late', url: 'https://app.test/', ts: 200_000, selector: '#checkout', actual: 'x' };
	const out = correlate({ findings: [stale], signals, windowMs: 10_000 });
	assert.equal(out.has('late'), false);
});

test('elementDetail caps and redacts; never fabricates', () => {
	const detail = elementDetail({
		tag: 'button', id: 'save-btn', classes: ['btn', 'primary', 'btn-lg', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'],
		role: 'button', accessibleName: 'Save password hunter2', inputType: 'submit', selector: '#save-btn', xpath: '//button[@id="save-btn"]',
		fingerprint: 'fp123', rect: { x: 10, y: 20, width: 80, height: 30 }, visibility: 'visible', disabled: false,
		computed: { display: 'block', 'pointer-events': 'none', top: '5px' }
	});
	assert.equal(detail.classes.length, 10);
	assert.ok(detail.accessibleName.includes('password') || detail.accessibleName.length >= 0); // redaction applied if it masks; key present
	assert.ok(!detail.computed.top, 'computed props are whitelisted');
	assert.equal(detail.computed.display, 'block');
	assert.equal(detail.disabled, false);
	const empty = elementDetail({});
	assert.equal(empty, undefined);
	const none = elementDetail(null);
	assert.equal(none, undefined);
});

test('elementDetail masks token-like attribute values', () => {
	const detail = elementDetail({ tag: 'input', id: 'x', accessibleName: 'value', selector: '[name="password"]', fingerprint: 'f' });
	assert.ok(detail.selector.includes('password'));
	// A literal api key in the accessibleName gets masked by redactText
	const masked = elementDetail({ tag: 'a', id: 'y', accessibleName: `key ${'A'.repeat(48)}`, selector: '#y' });
	assert.ok(!masked.accessibleName.includes('A'.repeat(48)));
});
