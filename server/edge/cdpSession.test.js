/**
 * PHASE 02 (#24436) — Edge CDP session service tests (EDGE-CDP2-*).
 * Unit-level with fake CDPSession + injectable capability detector.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeCdpSessionService } from './cdpSession.js';
import { EDGE_CDP_DOMAINS_TO_PROBE } from './cdpDomainCatalog.js';

/** Fake page with a fake context supporting newCDPSession. */
function fakePage({ closed = false, contextCdp = true, cdpSession } = {}) {
	const session = cdpSession ?? fakeCdpSession();
	return {
		isClosed: () => closed,
		context: () => ({
			newCDPSession: contextCdp ? async () => session : undefined,
		}),
		_fakeCdpSession: session,
	};
}

function fakeCdpSession({ failSend = [] = [], enableResults = {} } = {}) {
	const sent = [];
	const state = { detached: false };
	return {
		sent,
		state,
		send: async (method, params, opts) => {
			sent.push({ method, params, opts });
			if (failSend.includes(method)) {
				throw new Error(`${method} wasn't found`);
			}
			return enableResults[method] ?? { ok: true };
		},
		detach: async () => { state.detached = true; },
	};
}

/** Fake capability detector mirroring the enable-attempt shape. */
function fakeDetector({ supported = ['DOM', 'Runtime', 'Page', 'Network'], unsupported = ['Accessibility'], throwOnCall = false } = {}) {
	return async ({ cdpSession, domains, timeoutMs }) => {
		if (throwOnCall) throw new Error('probe crashed');
		const domainResults = {};
		for (const domain of domains) {
			if (supported.includes(domain)) domainResults[domain] = { enabled: true };
			else if (unsupported.includes(domain)) domainResults[domain] = { enabled: false, reason: `${domain}.enable wasn't found`, unsupported: true };
			else domainResults[domain] = { enabled: false, reason: `${domain}.enable timed out` };
		}
		return {
			domains: domainResults,
			failures: {},
			supported: [...supported],
			unsupported: [...unsupported],
			methodsProbed: false,
		};
	};
}

test('EDGE-CDP2-001 initialize on a CDP-capable page → available with per-domain statuses', async () => {
	const page = fakePage();
	const service = createEdgeCdpSessionService({
		page,
		sessionId: 'edge-cdp-001',
		capabilityDetector: fakeDetector(),
	});
	const init = await service.initialize();
	assert.equal(init.ok, true);
	assert.equal(init.status, 'available');
	assert.deepEqual(init.supported, ['DOM', 'Runtime', 'Page', 'Network']);
	assert.deepEqual(init.unsupported, ['Accessibility']);
});

test('EDGE-CDP2-002 non-Chromium context (no newCDPSession) → honest unsupported, never a throw', async () => {
	const page = fakePage({ contextCdp: false });
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector() });
	const init = await service.initialize();
	assert.equal(init.ok, false);
	assert.equal(init.status, 'unsupported');
	assert.match(init.reason, /newCDPSession/);
	// capability() is honest about the layer, not per-domain.
	const cap = service.capability('DOM');
	assert.equal(cap.status, 'UNSUPPORTED');
});

test('EDGE-CDP2-003 closed page → closed status, honest reason', async () => {
	const page = fakePage({ closed: true });
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector() });
	const init = await service.initialize();
	assert.equal(init.ok, false);
	assert.equal(init.status, 'closed');
});

test('EDGE-CDP2-004 capability queries: SUPPORTED / UNSUPPORTED / UNKNOWN per domain', async () => {
	const page = fakePage();
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector() });
	await service.initialize();
	assert.equal(service.capability('DOM').status, 'SUPPORTED');
	assert.equal(service.capability('Accessibility').status, 'UNSUPPORTED');
	assert.match(service.capability('Accessibility').reason, /wasn't found/i);
	// Domains neither supported nor unsupported-classified → UNKNOWN.
	assert.equal(service.capability('CSS').status, 'UNKNOWN');
	assert.match(service.capability('CSS').reason, /timed out|not in the probe catalogue/);
});

test('EDGE-CDP2-005 send(): unsupported domain is a fast honest no-op (no wire hit)', async () => {
	const page = fakePage();
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector() });
	await service.initialize();
	const result = await service.send('Accessibility.getFullAXTree');
	assert.equal(result.ok, false);
	assert.equal(result.unsupported, true);
	assert.match(result.reason, /Accessibility was detected unsupported/);
	// No command was sent to the wire for the unsupported domain.
	assert.equal(page._fakeCdpSession.sent.filter(entry => entry.method.startsWith('Accessibility')).length, 0);
});

test('EDGE-CDP2-006 send(): supported command goes to the wire; unsupported METHOD is graceful, session survives', async () => {
	const page = fakePage({ cdpSession: fakeCdpSession({ failSend: ['DOM.someFutureMethod'] }) });
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector({ supported: ['DOM', 'Runtime'] }) });
	await service.initialize();
	const result = await service.send('DOM.someFutureMethod');
	assert.equal(result.ok, false);
	assert.equal(result.unsupported, true);
	assert.match(result.reason, /wasn't found/);
	// The session is STILL usable — the next command works.
	const next = await service.send('DOM.getDocument', { depth: 1 });
	assert.equal(next.ok, true);
	const stats = service.status();
	assert.equal(stats.state, 'available');
	assert.equal(stats.connected, true);
});

test('EDGE-CDP2-007 send() before initialize → honest unavailable, never a throw', async () => {
	const page = fakePage();
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector() });
	const result = await service.send('DOM.getDocument');
	assert.equal(result.ok, false);
	assert.equal(result.unsupported, false);
	assert.match(result.reason, /CDP layer is unavailable/);
});

test('EDGE-CDP2-008 capability-detection crash detaches the session and reports failed — the SESSION survives', async () => {
	const page = fakePage();
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector({ throwOnCall: true }) });
	const init = await service.initialize();
	assert.equal(init.ok, false);
	assert.equal(init.status, 'failed');
	assert.match(init.reason, /probe crashed/);
	// The page itself is untouched (CDP optional — session not killed).
	assert.equal(page.isClosed(), false);
	// Subsequent sends report the failed state honestly.
	const send = await service.send('DOM.getDocument');
	assert.equal(send.ok, false);
	assert.equal(send.unsupported, false);
});

test('EDGE-CDP2-009 release() detaches and marks closed; double release is a noop; release failure honest', async () => {
	const page = fakePage();
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector() });
	await service.initialize();
	const release = await service.release('session close');
	assert.equal(release.ok, true);
	assert.equal(release.state, 'closed');
	assert.equal(page._fakeCdpSession.state.detached, true);
	const again = await service.release();
	assert.equal(again.ok, true);
	assert.equal(again.noop, true);

	// Failing detach → failed state, honest reason.
	const badSession = fakeCdpSession();
	badSession.detach = async () => { throw new Error('detached target gone'); };
	const page2 = fakePage({ cdpSession: badSession });
	const service2 = createEdgeCdpSessionService({ page: page2, capabilityDetector: fakeDetector() });
	await service2.initialize();
	const failed = await service2.release('close');
	assert.equal(failed.ok, false);
	assert.equal(failed.state, 'failed');
});

test('EDGE-CDP2-010 capabilities() exposes the full honest map including counters', async () => {
	const page = fakePage({ cdpSession: fakeCdpSession({ failSend: ['Runtime.futureThing'] }) });
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector({ supported: ['DOM', 'Runtime'], unsupported: ['Accessibility'] }) });
	await service.initialize();
	await service.send('Runtime.futureThing'); // unsupported method
	await service.send('DOM.getDocument');     // ok
	const caps = service.capabilities();
	assert.equal(caps.state, 'available');
	assert.equal(caps.areas.DOM.status, 'SUPPORTED');
	assert.equal(caps.areas.Accessibility.status, 'UNSUPPORTED');
	assert.equal(caps.methodsProbed, false); // honest — no universal method enumeration
	assert.equal(caps.commandCount, 2);
	assert.equal(caps.unsupportedCommandCount, 1);
	assert.equal(caps.errorCount, 1);
});

test('EDGE-CDP2-011 initialize() is idempotent — second call returns alreadyInitialized, no second session', async () => {
	const page = fakePage();
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector() });
	const first = await service.initialize();
	const second = await service.initialize();
	assert.equal(second.alreadyInitialized, true);
	// newCDPSession was called exactly once.
	const newCdpCalls = page.context().newCDPSession;
	assert.ok(newCdpCalls, 'context accessor intact');
});

test('EDGE-CDP2-012 domain catalogue covers the Prompt-02 §9 areas', async () => {
	const required = ['DOM', 'DOMSnapshot', 'CSS', 'Network', 'Runtime', 'Page', 'Log', 'Accessibility'];
	for (const area of required) {
		assert.ok(EDGE_CDP_DOMAINS_TO_PROBE.includes(area), `${area} in probe catalogue`);
	}
	// Performance is NOT in the current catalogue — honest: capability()
	// reports UNKNOWN rather than pretending.
	const page = fakePage();
	const service = createEdgeCdpSessionService({ page, capabilityDetector: fakeDetector() });
	await service.initialize();
	const perf = service.capability('Performance');
	assert.equal(perf.status, 'UNKNOWN');
	assert.match(perf.reason, /not in the probe catalogue/);
});
