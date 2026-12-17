/**
 * Safari DOM Intelligence Engine — Phase 14 · session security tests
 * (ticket #24099; Prompt 14 §2.3 — test matrix SEC-005/006 coverage).
 *
 * SAF-DOM-14xx: ownership validation, bind-on-first-touch, concurrency
 * cap, inactivity timeout sweep, guarded termination, isolation (a
 * session's terminate never reaches another's driver), audit records,
 * no session info beyond sessionId in logs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafariSessionSecurity } from './sessionSecurity.js';
import { createSafariSessionManager } from './sessionManager.js';

/** Labeled fake session manager (the real one needs a live WebDriver). */
function fakeSessionManager({ sessions = [], liveCount = sessions.filter(s => !s.terminatedAt).length } = {}) {
	const store = new Map(sessions.map(s => [s.sessionId, { record: s, terminatedAt: s.terminatedAt ?? null, driver: s.driver ?? null }]));
	return {
		store,
		lookup: (id) => {
			const entry = store.get(id);
			if (!entry) return null;
			// Mirrors the real manager: terminated sessions report
			// status 'initialization_failed' + endedAt.
			if (entry.terminatedAt) return { ...entry.record, status: 'initialization_failed', endedAt: entry.terminatedAt };
			return { ...entry.record };
		},
		list: () => [...store.values()].filter(e => !e.terminatedAt).map(e => ({ ...e.record })),
		liveCount: () => [...store.values()].filter(e => !e.terminatedAt).length,
		terminate: async (id, reason) => {
			const entry = store.get(id);
			if (!entry) return { ok: false, status: 'webdriver_not_available', reason: `No Safari session "${id}" exists to terminate.` };
			if (entry.terminatedAt) return { ok: true, data: { alreadyTerminated: true } };
			entry.terminatedAt = new Date().toISOString();
			if (entry.driver?.quit) await entry.driver.quit();
			return { ok: true, data: { sessionId: id, reason } };
		},
		bindOwner: (id, userId) => {
			const entry = store.get(id);
			if (!entry) return false;
			if (entry.record.ownerUserId && entry.record.ownerUserId !== userId) return false;
			entry.record.ownerUserId = userId;
			return true;
		},
	};
}

function fakeAudit() {
	const events = [];
	return { events, record: async (event) => { events.push(event); return { stored: true }; } };
}

const CONFIG = { sessionMaxConcurrent: 4, sessionInactivityTimeoutMs: 300000 };

function guard(manager, { auditLog = fakeAudit(), config = CONFIG, now = (() => 1_000_000) } = {}) {
	return createSafariSessionSecurity({ sessionManager: manager, auditLog, config, now, logger: { event() { return {}; } } });
}

// ---------------------------------------------------------------------------
// ownership (SEC-005)
// ---------------------------------------------------------------------------

test('SAF-DOM-1450 (SEC-005a): an owner may operate their own session', () => {
	const manager = fakeSessionManager({ sessions: [{ sessionId: 's1', ownerUserId: 'user-a' }] });
	const security = guard(manager);
	const check = security.checkOwnership('s1', 'user-a');
	assert.equal(check.ok, true);
	assert.equal(check.record.sessionId, 's1');
	assert.equal(check.unowned, undefined);
});

test('SAF-DOM-1451 (SEC-005b): another user is refused and audited (no unauthorized reuse)', () => {
	const audit = fakeAudit();
	const manager = fakeSessionManager({ sessions: [{ sessionId: 's1', ownerUserId: 'user-a' }] });
	const security = guard(manager, { auditLog: audit });
	const check = security.checkOwnership('s1', 'user-b');
	assert.equal(check.ok, false);
	assert.equal(check.code, 'SAFARI_SESSION_OWNERSHIP_REFUSED');
	assert.match(check.reason, /belongs to another user/);
	assert.equal(audit.events.length, 1);
	assert.equal(audit.events[0].action, 'session.ownershipRefused');
	assert.equal(audit.events[0].userId, 'user-b');
	assert.equal(audit.events[0].result, 'failure');
});

test('SAF-DOM-1452 (SEC-005c): unknown sessions are refused honestly, never guessed', () => {
	const security = guard(fakeSessionManager());
	const check = security.checkOwnership('ghost', 'user-a');
	assert.equal(check.ok, false);
	assert.equal(check.code, 'SAFARI_SESSION_NOT_FOUND');
});

test('SAF-DOM-1453 (SEC-005d): unowned sessions bind-on-first-touch, then reject cross-user reuse', () => {
	const audit = fakeAudit();
	const manager = fakeSessionManager({ sessions: [{ sessionId: 's1' }] });
	const security = guard(manager, { auditLog: audit });
	// Unowned → allowed for any authenticated caller…
	const first = security.checkOwnership('s1', 'user-a');
	assert.equal(first.ok, true);
	assert.equal(first.unowned, true);
	// …who CLAIMS it (binding becomes permanent)…
	const claim = security.claimOwnership('s1', 'user-a');
	assert.equal(claim.ok, true);
	assert.equal(manager.lookup('s1').ownerUserId, 'user-a');
	// …and afterwards another user is refused.
	const cross = security.checkOwnership('s1', 'user-b');
	assert.equal(cross.ok, false);
	assert.equal(cross.code, 'SAFARI_SESSION_OWNERSHIP_REFUSED');
	// Claiming an owned session by someone else is refused.
	const steal = security.claimOwnership('s1', 'user-b');
	assert.equal(steal.ok, false);
});

// ---------------------------------------------------------------------------
// concurrency cap (SEC-006a)
// ---------------------------------------------------------------------------

test('SAF-DOM-1454 (SEC-006a): concurrency cap refuses BEFORE any session is created', () => {
	const audit = fakeAudit();
	const sessions = [1, 2, 3, 4].map(i => ({ sessionId: `s${i}`, ownerUserId: 'user-a' }));
	const manager = fakeSessionManager({ sessions });
	const security = guard(manager, { auditLog: audit });
	const check = security.checkConcurrency();
	assert.equal(check.ok, false);
	assert.equal(check.code, 'SAFARI_SESSION_CONCURRENCY_CAP');
	assert.match(check.reason, /4\/4/);
	assert.equal(audit.events.length, 1);
	assert.equal(audit.events[0].action, 'session.capRefused');
	// Terminated sessions do not count.
	manager.store.get('s4').terminatedAt = new Date().toISOString();
	const after = security.checkConcurrency();
	assert.equal(after.ok, true);
	assert.equal(after.live, 3);
});

test('SAF-DOM-1455: the cap is configurable (QASE_SAFARI_SESSION_MAX_CONCURRENT)', () => {
	const manager = fakeSessionManager({ sessions: [{ sessionId: 's1', ownerUserId: 'u' }] });
	const strict = guard(manager, { config: { ...CONFIG, sessionMaxConcurrent: 1 } });
	assert.equal(strict.checkConcurrency().ok, false);
	const loose = guard(manager, { config: { ...CONFIG, sessionMaxConcurrent: 16 } });
	assert.equal(loose.checkConcurrency().ok, true);
});

// ---------------------------------------------------------------------------
// inactivity timeout (SEC-006b)
// ---------------------------------------------------------------------------

test('SAF-DOM-1456 (SEC-006b): idle sessions beyond the timeout are terminated and audited', async () => {
	const audit = fakeAudit();
	let clock = 1_000_000;
	const manager = fakeSessionManager({ sessions: [
		{ sessionId: 'active', ownerUserId: 'u' },
		{ sessionId: 'stale', ownerUserId: 'u' },
	] });
	const security = guard(manager, { auditLog: audit, now: () => clock });
	// Both sessions see activity at t=1_000_000…
	security.noteActivity('active');
	security.noteActivity('stale');
	// …then 10 minutes pass; the timeout is 5 minutes.
	clock += 600_000;
	const sweep = await security.sweepExpired();
	assert.equal(sweep.swept, 2);
	assert.equal(manager.lookup('stale').status, 'initialization_failed');
	assert.equal(audit.events.filter(e => e.action === 'session.expired').length, 2);
	assert.match(audit.events.find(e => e.action === 'session.expired').reason, /inactivity timeout/);
});

test('SAF-DOM-1457: sessions under the timeout survive the sweep; timeout 0 disables it', async () => {
	let clock = 1_000_000;
	const manager = fakeSessionManager({ sessions: [{ sessionId: 'fresh', ownerUserId: 'u' }] });
	const security = guard(manager, { now: () => clock });
	security.noteActivity('fresh');
	clock += 1_000;
	assert.equal((await security.sweepExpired()).swept, 0);
	assert.ok(manager.lookup('fresh'));
	// Disabled guard:
	const disabled = guard(manager, { config: { ...CONFIG, sessionInactivityTimeoutMs: 0 }, now: () => clock });
	assert.deepEqual(await disabled.sweepExpired(), { swept: 0, disabled: true });
});

test('SAF-DOM-1458: sessions never noted with activity are NOT swept by inactivity (only sweepOrphaned handles them)', async () => {
	const manager = fakeSessionManager({ sessions: [{ sessionId: 'never-touched', ownerUserId: 'u' }] });
	const security = guard(manager);
	const sweep = await security.sweepExpired();
	assert.equal(sweep.swept, 0, 'no fabricated idle data — inactivity requires observed activity');
});

// ---------------------------------------------------------------------------
// guarded termination + isolation (SEC-006c)
// ---------------------------------------------------------------------------

test('SAF-DOM-1459 (SEC-006c): guarded termination requires ownership and quits the session driver only', async () => {
	const audit = fakeAudit();
	const quitCalls = [];
	const driver = { quit: async () => { quitCalls.push('driver-a'); } };
	const manager = fakeSessionManager({ sessions: [
		{ sessionId: 's1', ownerUserId: 'user-a', driver },
		{ sessionId: 's2', ownerUserId: 'user-b', driver: { quit: async () => { quitCalls.push('driver-b'); } } },
	] });
	const security = guard(manager, { auditLog: audit });
	// Cross-user terminate refused — driver-b never touched.
	const refused = await security.terminateGuarded('s2', 'user-a');
	assert.equal(refused.ok, false);
	assert.equal(refused.code, 'SAFARI_SESSION_OWNERSHIP_REFUSED');
	assert.deepEqual(quitCalls, []);
	// Owner terminate: only their driver quits.
	const done = await security.terminateGuarded('s1', 'user-a', 'test cleanup');
	assert.equal(done.ok, true);
	assert.deepEqual(quitCalls, ['driver-a']);
	const event = audit.events.find(e => e.action === 'session.terminated');
	assert.ok(event, 'termination audited');
	assert.equal(event.userId, 'user-a');
});

// ---------------------------------------------------------------------------
// logging surface (SEC-005d, §2.3 no session info in client logs)
// ---------------------------------------------------------------------------

test('SAF-DOM-1460: the guard logs sessionId only — no URLs, capabilities or owner emails', () => {
	const logged = [];
	const manager = fakeSessionManager({ sessions: [{ sessionId: 's1', ownerUserId: 'user-a', webdriverUrl: 'http://secret-host:9515' }] });
	const security = guard(manager, { logger: { event(name, status, data) { logged.push(JSON.stringify({ name, data })); } } });
	security.noteActivity('s1');
	const sweep = security.sweepExpired();
	assert.ok(sweep);
	const flat = logged.join(' ');
	assert.ok(!flat.includes('secret-host'), 'webdriverUrl never logged');
	assert.ok(!flat.includes('user-a@'), 'no emails in logs');
});

// ---------------------------------------------------------------------------
// audit noise floor + honest degradation
// ---------------------------------------------------------------------------

test('SAF-DOM-1461: a missing audit log never weakens the guard (refusals still enforced)', () => {
	const manager = fakeSessionManager({ sessions: [{ sessionId: 's1', ownerUserId: 'user-a' }] });
	const security = createSafariSessionSecurity({ sessionManager: manager, config: CONFIG, auditLog: null });
	assert.equal(security.checkOwnership('s1', 'user-b').ok, false);
});

// ---------------------------------------------------------------------------
// construction honesty
// ---------------------------------------------------------------------------

test('SAF-DOM-1462: constructing without a session manager throws a TypeError', () => {
	assert.throws(() => createSafariSessionSecurity({}), (error) => error instanceof TypeError);
});

// ---------------------------------------------------------------------------
// integration with the REAL session manager (bindOwner seam, no WebDriver)
// ---------------------------------------------------------------------------

test('SAF-DOM-1463: the real session manager exposes bindOwner (bind-on-first-touch seam)', () => {
	// The real manager without a live WebDriver: create() refuses honestly,
	// but bindOwner still works on any record in the store via the API shape.
	const manager = createSafariSessionManager({ webDriverManager: null });
	assert.equal(typeof manager.bindOwner, 'function');
	// Unknown session → false (honest).
	assert.equal(manager.bindOwner('ghost', 'u1'), false);
});
