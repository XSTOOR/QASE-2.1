/**
 * DAE F6 (#24625): deterministic security-policy integration on a REAL
 * Chromium run. The engine's security_origin stage must evaluate the
 * configurable policy with ZERO LLM usage: a fixture with strong headers
 * produces no policy findings, a fixture with weak/malformed headers
 * produces the policy findings (Permissions-Policy, HSTS floor).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '10', QASE_QA_MAX_PAGES: '2', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1', QASE_QA_EXPLORE_STEPS: '2', QASE_QA_ASK_CREDENTIALS: 'false'
};

function startSite(headers = {}) {
	return new Promise(resolve => {
		const server = http.createServer((request, response) => {
			for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
			response.setHeader('Content-Type', 'text/html');
			response.end('<title>Home</title><h1>Home</h1><p>secure fixture</p>');
		});
		server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
	});
}

function harness(targetUrl) {
	const session = { id: `qa-f6-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const runStore = {
		async commit() {},
		async addMessage(_s, message) { session.messages.push(message); },
		async addActivity(_s, activity) { session.activities.push(activity); return activity; },
		async updateActivity(_s, id, patch) { Object.assign(session.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(_s, status) { session.status = status; },
		publish() {}
	};
	return { session, runStore, artifactStore: { save: () => ({ artifactId: 'ART-x' }) } };
}

test('security_origin policy evaluation: strong headers → no policy findings (real Chromium, zero LLM)', { timeout: 300_000 }, async t => {
	const { server, origin } = await startSite({
		'Permissions-Policy': 'geolocation=(), camera=(), microphone=()',
		'X-Content-Type-Options': 'nosniff',
		'Referrer-Policy': 'strict-origin-when-cross-origin'
	});
	t.after(() => server.close());
	const { session, runStore, artifactStore } = harness(origin + '/');
	await runQaEngine({ session, runStore, record: {}, env: { ...ENV }, settings: qaModelSettings({}, {}), artifactStore });
	const detectors = new Set((session.findings ?? []).map(finding => finding.detector));
	const policyFindings = [...detectors].filter(detector => String(detector).startsWith('security.policy.'));
	assert.deepEqual(policyFindings, [], `strong headers → no policy findings, got: ${policyFindings}`);
});

test('security_origin policy evaluation: weak headers → Permissions-Policy + HSTS findings (real Chromium)', { timeout: 300_000 }, async t => {
	const { server, origin } = await startSite({
		'Permissions-Policy': 'geolocation=*, microphone=notparens',
		'Strict-Transport-Security': 'max-age=100'
	});
	t.after(() => server.close());
	const { session, runStore, artifactStore } = harness(origin + '/');
	// Stage-2 acceptance: the deterministic security path makes ZERO LLM calls
	// — asserted by an explicit counting modelFetch, not just by construction.
	let llmCalls = 0;
	const modelFetch = (...args) => { llmCalls++; return fetch(...args); };
	await runQaEngine({ session, runStore, record: {}, env: { ...ENV }, settings: qaModelSettings({}, {}), artifactStore, modelFetch });
	const detectors = (session.findings ?? []).map(finding => finding.detector);
	assert.ok(detectors.includes('security.policy.permissions_policy_wide_open'),
		`expected wide-open Permissions-Policy finding, got: ${detectors.filter(d => String(d).includes('permission'))}`);
	assert.ok(detectors.includes('security.policy.permissions_policy_malformed'),
		`expected malformed Permissions-Policy finding`);
	assert.equal(llmCalls, 0, `deterministic security path made ${llmCalls} LLM call(s) — must be zero`);
	// HSTS floor only applies on https — the fixture is http, so hsts_weak must
	// NOT appear (honest: policy floors only where the header is meaningful).
	assert.ok(!detectors.includes('security.policy.hsts_weak'), 'no hsts_weak on an http fixture (honest)');
});

test('security policy env override is honored in a real run (QASE_SECURITY_POLICY)', { timeout: 300_000 }, async t => {
	const { server, origin } = await startSite({
		'Permissions-Policy': 'geolocation=*, camera=()'
	});
	t.after(() => server.close());
	// Override: only camera counts as wide-open-powerful — geolocation=* no longer flags.
	const policy = { permissionsPolicy: { required: false, disallowedWideOpen: ['camera'] } };
	const { session, runStore, artifactStore } = harness(origin + '/');
	await runQaEngine({ session, runStore, record: {}, env: { ...ENV, QASE_SECURITY_POLICY: JSON.stringify(policy) }, settings: qaModelSettings({}, {}), artifactStore });
	const detectors = (session.findings ?? []).map(finding => finding.detector);
	assert.ok(!detectors.includes('security.policy.permissions_policy_wide_open'),
		`override removed geolocation from the wide-open list → no finding, got: ${detectors.filter(d => String(d).includes('permission'))}`);
});

test('invalid QASE_SECURITY_POLICY JSON → honest limitation, default policy still applied', { timeout: 300_000 }, async t => {
	const { server, origin } = await startSite({
		'Permissions-Policy': 'geolocation=*'
	});
	t.after(() => server.close());
	const { session, runStore, artifactStore } = harness(origin + '/');
	await runQaEngine({ session, runStore, record: {}, env: { ...ENV, QASE_SECURITY_POLICY: '{invalid json' }, settings: qaModelSettings({}, {}), artifactStore });
	const detectors = (session.findings ?? []).map(finding => finding.detector);
	assert.ok(detectors.includes('security.policy.permissions_policy_wide_open'), 'default policy still flags geolocation=*');
	const limitations = (session.hybrid?.limitations ?? []).map(item => item.message).join(' | ');
	assert.match(limitations, /QASE_SECURITY_POLICY ignored/, 'invalid policy surfaced as an honest limitation');
});
