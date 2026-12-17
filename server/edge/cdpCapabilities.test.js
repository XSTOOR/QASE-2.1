/**
 * Edge CDP capability detection tests (PROMPT 00, ticket #24334).
 * EDGE-CDP-001…
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { detectEdgeCdpCapabilities, edgeCdpCommand } from './cdpCapabilities.js';
import { EDGE_CDP_DOMAINS_TO_PROBE } from './cdpDomainCatalog.js';

function fakeSession(behaviour) {
	return {
		send: async (method) => {
			const decision = behaviour[method];
			if (decision instanceof Error) throw decision;
			if (typeof decision === 'function') return decision();
			if (decision !== undefined) return decision;
			return { ok: true };
		},
	};
}

test('EDGE-CDP-001 successful enables report supported domains', async () => {
	const session = fakeSession({});
	const result = await detectEdgeCdpCapabilities({ cdpSession: session, domains: ['DOM', 'Runtime'] });
	assert.equal(result.domains.DOM.enabled, true);
	assert.equal(result.domains.Runtime.enabled, true);
	assert.deepEqual(result.supported, ['DOM', 'Runtime']);
	assert.deepEqual(result.unsupported, []);
});

test('EDGE-CDP-002 a rejected domain enable is classified unsupported, never a crash', async () => {
	const session = fakeSession({
		'Network.enable': new Error("Protocol error (Network.enable): 'Network.enable' wasn't found"),
	});
	const result = await detectEdgeCdpCapabilities({ cdpSession: session, domains: ['Network', 'DOM'] });
	assert.equal(result.domains.Network.enabled, false);
	assert.equal(result.domains.Network.unsupported, true);
	assert.match(result.domains.Network.reason, /wasn't found/);
	assert.ok(result.unsupported.includes('Network'));
	assert.equal(result.domains.DOM.enabled, true); // other domains unaffected
});

test('EDGE-CDP-003 a non-protocol failure (timeout) is NOT marked unsupported', async () => {
	const session = fakeSession({
		'Animation.enable': new Error('Command timed out after 5000ms'),
	});
	const result = await detectEdgeCdpCapabilities({ cdpSession: session, domains: ['Animation'] });
	assert.equal(result.domains.Animation.enabled, false);
	assert.equal(result.domains.Animation.unsupported, undefined); // timeout ≠ unsupported: honest distinction
	assert.equal(result.unsupported.length, 0);
	assert.ok(result.failures.Animation);
});

test('EDGE-CDP-004 detection requires a live session — loud failure, not fabricated results', async () => {
	await assert.rejects(() => detectEdgeCdpCapabilities({ cdpSession: null }), /live CDPSession/);
});

test('EDGE-CDP-005 edgeCdpCommand converts failures to structured results, never throws', async () => {
	const session = fakeSession({
		'Page.getNavigationHistory': { entries: [] },
		'DOMDebugger.getEventListeners': new Error("Protocol error: 'DOMDebugger.getEventListeners' not found"),
	});
	const ok = await edgeCdpCommand(session, 'Page.getNavigationHistory');
	assert.equal(ok.ok, true);
	assert.deepEqual(ok.result, { entries: [] });

	const unsupported = await edgeCdpCommand(session, 'DOMDebugger.getEventListeners');
	assert.equal(unsupported.ok, false);
	assert.equal(unsupported.unsupported, true);
	assert.match(unsupported.reason, /not found/);

	const noSession = await edgeCdpCommand(null, 'Page.getNavigationHistory');
	assert.equal(noSession.ok, false);
	assert.equal(noSession.unsupported, true);
});

test('EDGE-CDP-006 the probe catalogue covers the phase-relevant domains', () => {
	for (const domain of ['DOM', 'DOMSnapshot', 'CSS', 'Runtime', 'Page', 'Network', 'Log', 'Accessibility', 'Animation']) {
		assert.ok(EDGE_CDP_DOMAINS_TO_PROBE.includes(domain), `catalogue should include ${domain}`);
	}
});

test('EDGE-CDP-007 method-level availability is honestly marked as not enumerated', async () => {
	const session = fakeSession({});
	const result = await detectEdgeCdpCapabilities({ cdpSession: session, domains: ['DOM'] });
	assert.equal(result.methodsProbed, false); // no universal enumeration exists — no claims made
});
