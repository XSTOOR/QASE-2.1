/**
 * Safari DOM Intelligence Engine — Phase 14 · security foundation tests
 * (ticket #24097; SAF-DOM-1401..14xx series start).
 *
 * Covers the three #24097 modules: securityConfig (env resolution, honest
 * invalid/clamped reporting, default-off master gates), auditLog (dual-store
 * persistence, deep masking, retention, honest persistence failure) and
 * killSwitch (rollback lever honored independently of the security master
 * gate, honest disabled envelope, config-change audit).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
import {
	resolveSafariSecurityConfig,
	SAFARI_SECURITY_ENV_KEYS,
	SAFARI_SCRIPT_TRUST_MODES,
} from './securityConfig.js';
import {
	createSafariAuditLog,
	maskAuditDetails,
	AUDIT_SENSITIVE_KEYS,
	SAFARI_AUDIT_ACTIONS,
} from './auditLog.js';
import {
	createSafariKillSwitch,
	safariDisabledResult,
	gateRunServiceOnKillSwitch,
} from './killSwitch.js';

// ---------------------------------------------------------------------------
// securityConfig — SAF-DOM-1401..1406
// ---------------------------------------------------------------------------

test('SAF-DOM-1401: defaults resolve with every Phase 14 key present, master gates OFF', () => {
	const config = resolveSafariSecurityConfig({});
	assert.equal(config.enabled, false, 'security master gate default OFF');
	assert.equal(config.killSwitch, false, 'kill switch default OFF');
	assert.equal(config.urlAllowHttp, false, 'https-only default');
	assert.deepEqual(config.urlAllowedPrivateHosts, [], 'empty private-host allowlist by default');
	assert.equal(config.urlRedirectRevalidation, true);
	assert.equal(config.sessionInactivityTimeoutMs, 300000);
	assert.equal(config.sessionMaxConcurrent, 4);
	assert.equal(config.scriptTrustMode, 'allowlist');
	assert.equal(config.auditEnabled, true);
	assert.equal(config.auditRetentionDays, 90);
	assert.equal(config.perfEnabled, false, 'perf master gate default OFF');
	assert.equal(config.perfMemoryWarnMb, 1024);
	assert.equal(config.perfMemoryCriticalMb, 2048);
	assert.equal(config.evidenceRetentionDays, 90);
	assert.equal(config.healthIntervalMs, 0);
	assert.deepEqual(config.invalid, []);
	assert.deepEqual(config.clamped, []);
});

test('SAF-DOM-1402: the key catalogue matches the 15 registered backend env keys', () => {
	assert.equal(SAFARI_SECURITY_ENV_KEYS.length, 15);
	const keys = SAFARI_SECURITY_ENV_KEYS.map((entry) => entry.key);
	// The exact 15 keys registered through the backend (ids 57559–57573).
	assert.deepEqual(keys, [
		'QASE_SAFARI_SECURITY_ENABLED',
		'QASE_SAFARI_KILL_SWITCH',
		'QASE_SAFARI_URL_ALLOW_HTTP',
		'QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS',
		'QASE_SAFARI_URL_REDIRECT_REVALIDATION',
		'QASE_SAFARI_SESSION_INACTIVITY_TIMEOUT_MS',
		'QASE_SAFARI_SESSION_MAX_CONCURRENT',
		'QASE_SAFARI_SCRIPT_TRUST_MODE',
		'QASE_SAFARI_AUDIT_ENABLED',
		'QASE_SAFARI_AUDIT_RETENTION_DAYS',
		'QASE_SAFARI_PERF_ENABLED',
		'QASE_SAFARI_PERF_MEMORY_WARN_MB',
		'QASE_SAFARI_PERF_MEMORY_CRITICAL_MB',
		'QASE_SAFARI_EVIDENCE_RETENTION_DAYS',
		'QASE_SAFARI_HEALTH_INTERVAL_MS',
	]);
	for (const entry of SAFARI_SECURITY_ENV_KEYS) {
		assert.equal(typeof entry.description, 'string');
		assert.ok(entry.description.length > 20, `${entry.key} documented`);
	}
});

test('SAF-DOM-1403: invalid values fall back with honest invalid entries, never silent', () => {
	const config = resolveSafariSecurityConfig({
		QASE_SAFARI_SECURITY_ENABLED: 'yes',
		QASE_SAFARI_SESSION_MAX_CONCURRENT: 'four',
		QASE_SAFARI_AUDIT_RETENTION_DAYS: 'week',
		QASE_SAFARI_SCRIPT_TRUST_MODE: 'open',
	});
	assert.equal(config.enabled, false, 'invalid bool → fallback false');
	assert.equal(config.sessionMaxConcurrent, 4);
	assert.equal(config.auditRetentionDays, 90);
	assert.equal(config.scriptTrustMode, 'allowlist');
	assert.equal(config.invalid.length, 4, 'each invalid key reported by name');
	assert.ok(config.invalid.some((entry) => entry.includes('QASE_SAFARI_SECURITY_ENABLED')));
	assert.ok(config.invalid.some((entry) => entry.includes('QASE_SAFARI_SESSION_MAX_CONCURRENT')));
	assert.ok(config.invalid.some((entry) => entry.includes('QASE_SAFARI_AUDIT_RETENTION_DAYS')));
	assert.ok(config.invalid.some((entry) => entry.includes('QASE_SAFARI_SCRIPT_TRUST_MODE')));
});

test('SAF-DOM-1404: out-of-range integers clamp with a note', () => {
	const config = resolveSafariSecurityConfig({
		QASE_SAFARI_SESSION_MAX_CONCURRENT: '99',
		QASE_SAFARI_SESSION_INACTIVITY_TIMEOUT_MS: '-5',
		QASE_SAFARI_AUDIT_RETENTION_DAYS: '2',
	});
	assert.equal(config.sessionMaxConcurrent, 16, 'clamped to max 16');
	assert.equal(config.sessionInactivityTimeoutMs, 0, 'clamped to min 0');
	assert.equal(config.auditRetentionDays, 7, 'clamped to min 7');
	assert.deepEqual(config.clamped, [
		'QASE_SAFARI_SESSION_INACTIVITY_TIMEOUT_MS',
		'QASE_SAFARI_SESSION_MAX_CONCURRENT',
		'QASE_SAFARI_AUDIT_RETENTION_DAYS',
	]);
});

test('SAF-DOM-1405: host list parsing — trim, dedupe, lowercase, empty → default', () => {
	const config = resolveSafariSecurityConfig({
		QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS: 'QA-Host.internal, qa-host.internal , 127.0.0.1,',
	});
	assert.deepEqual(config.urlAllowedPrivateHosts, ['qa-host.internal', '127.0.0.1']);
	const emptyList = resolveSafariSecurityConfig({ QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS: ' , ,' });
	assert.deepEqual(emptyList.urlAllowedPrivateHosts, []);
	assert.equal(emptyList.invalid.length, 0, 'blank list = unset = inherit, not invalid');
	// Whitespace-only but with real content is NOT inherit:
	const junk = resolveSafariSecurityConfig({ QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS: '  ' });
	assert.deepEqual(junk.urlAllowedPrivateHosts, [], 'whitespace-only = unset');
});

test('SAF-DOM-1406: script trust vocabulary is frozen and only allowlist/off are legal', () => {
	assert.deepEqual([...SAFARI_SCRIPT_TRUST_MODES], ['allowlist', 'off']);
	assert.throws(() => SAFARI_SCRIPT_TRUST_MODES.push('open'), /frozen|read-only|not extensible/i);
});

// ---------------------------------------------------------------------------
// auditLog — SAF-DOM-1407..1413
// ---------------------------------------------------------------------------

/** Minimal labeled fake runStore (interactionStorage test convention). */
function fakeRunStore() {
	const committed = [];
	return {
		committed,
		async commit(session, kind, payload) {
			committed.push({ session, kind, payload });
			return { ok: true };
		},
	};
}

function fakeLogger() {
	const events = [];
	return { events, event(name, data) { events.push({ name, data }); }, warn(name, data) { events.push({ name, data }); } };
}

test('SAF-DOM-1407: audit log persists to the local runStore seam (safari-audit kind)', async () => {
	const store = fakeRunStore();
	const audit = createSafariAuditLog({ runStore: store, logger: fakeLogger() });
	const result = await audit.record({ action: 'session.created', userId: 'user-1', projectId: 'proj-9', sessionId: 'sess-1' });
	assert.equal(result.stored, true);
	assert.equal(result.backend, 'local');
	assert.equal(store.committed.length, 1);
	assert.equal(store.committed[0].kind, 'safari-audit');
	assert.equal(store.committed[0].payload.audit.action, 'session.created');
});

test('SAF-DOM-1408: sensitive keys are masked deeply, before any storage, by key NAME', async () => {
	const store = fakeRunStore();
	const audit = createSafariAuditLog({ runStore: store, logger: fakeLogger() });
	await audit.record({
		action: 'session.created',
		sessionId: 'sess-1',
		details: {
			nested: { password: 'hunter2', Authorization: 'Bearer abc', deep: [{ api_key: 'sk-123', safe: 'keep' }] },
		},
	});
	const stored = JSON.stringify(store.committed[0].payload.audit);
	assert.ok(stored.includes('[REDACTED]'));
	assert.ok(!stored.includes('hunter2'));
	assert.ok(!stored.includes('Bearer abc'));
	assert.ok(!stored.includes('sk-123'));
	assert.ok(stored.includes('keep'));
	// §3.9 identifier carve-out: the record's own contract fields (userId,
	// projectId, executionId, sessionId…) are stored VERBATIM for
	// session-lifecycle correlation; only the free-form details payload is
	// masked. Reviewer WARN-1 fix.
	const [row] = audit.list();
	assert.equal(row.sessionId, 'sess-1');
	assert.equal(row.action, 'session.created');
	assert.equal(row.details.nested.password, '[REDACTED]');
	assert.equal(row.details.nested.deep[0].safe, 'keep');
});

test('SAF-DOM-1409: record never throws — persistence failure is reported honestly', async () => {
	const failing = { async commit() { throw new Error('disk full'); } };
	const audit = createSafariAuditLog({ runStore: failing, logger: fakeLogger() });
	const result = await audit.record({ action: 'execution.request' });
	assert.equal(result.stored, false);
	assert.equal(result.backend, 'local');
	assert.ok(result.reason.includes('disk full'));
	assert.equal(audit.stats().persistFailures, 1);
	assert.equal(audit.list().length, 1, 'in-memory ring still holds the record');
});

test('SAF-DOM-1410: unknown actions are recorded honestly, never silently coerced', async () => {
	const store = fakeRunStore();
	const audit = createSafariAuditLog({ runStore: store, logger: fakeLogger() });
	await audit.record({ action: 'totally.unknown' });
	const [row] = audit.list();
	assert.equal(row.action, 'totally.unknown');
	assert.ok(SAFARI_AUDIT_ACTIONS.includes('session.created'));
	assert.ok(!SAFARI_AUDIT_ACTIONS.includes('totally.unknown'));
});

test('SAF-DOM-1411: FIFO + retention eviction is logged, never silent', async () => {
	const store = fakeRunStore();
	const clock = { now: () => '2026-12-10T12:00:00.000Z' };
	const audit = createSafariAuditLog({ runStore: store, logger: fakeLogger(), clock });
	// Two fresh entries land in the ring (both survive the in-record sweep).
	await audit.record({ action: 'session.created' });
	await audit.record({ action: 'session.terminated' });
	assert.equal(audit.list().length, 2);
	// Age the first entry 100 days back (retention 90) via the ring reference.
	const [old] = audit.list();
	stateOverrideTimestamp(old, '2026-08-01T12:00:00.000Z');
	const evicted = audit.evict();
	assert.equal(evicted, 1, 'expired record removed by the sweep');
	assert.equal(audit.list().length, 1);
	assert.equal(audit.list()[0].action, 'session.terminated');
	assert.equal(audit.stats().evicted, 1);
});

test('SAF-DOM-1412: postgres repository without the method degrades honestly (no fabricated storage)', async () => {
	const repository = {}; // no persistSafariAudit
	const audit = createSafariAuditLog({ repository, logger: fakeLogger() });
	const result = await audit.record({ action: 'config.change' });
	assert.equal(result.stored, false);
	assert.equal(result.backend, 'postgres');
	assert.ok(result.reason.includes('persistSafariAudit'));
});

test('SAF-DOM-1413: no backend throws SAFARI_AUDIT_NO_BACKEND (honest construction failure)', () => {
	assert.throws(() => createSafariAuditLog({ logger: fakeLogger() }), (error) => error.code === 'SAFARI_AUDIT_NO_BACKEND');
});

/** Test helper: force a record's timestamp inside the in-memory ring. */
function stateOverrideTimestamp(entry, iso) {
	entry.timestamp = iso;
}

// ---------------------------------------------------------------------------
// killSwitch — SAF-DOM-1414..1419
// ---------------------------------------------------------------------------

test('SAF-DOM-1414: kill switch OFF → checkDisabled returns null (execution proceeds)', () => {
	const killSwitch = createSafariKillSwitch({ getEnabled: () => false });
	assert.equal(killSwitch.isDisabled(), false);
	assert.equal(killSwitch.checkDisabled('snapshot-run'), null);
});

test('SAF-DOM-1415: kill switch ON → honest disabled envelope, no fabricated run', () => {
	const killSwitch = createSafariKillSwitch({ getEnabled: () => true });
	const result = killSwitch.checkDisabled('snapshot-run', 'phase-14 rollback drill');
	assert.equal(result.ok, false);
	assert.equal(result.status, 'disabled');
	assert.equal(result.data, null);
	assert.equal(result.trigger, 'snapshot-run');
	assert.equal(result.note, 'phase-14 rollback drill');
	assert.ok(result.reason.includes('QASE_SAFARI_KILL_SWITCH'));
	assert.ok(result.reason.includes('no run fabricated'));
});

test('SAF-DOM-1416: the kill switch is honored independently of the security master gate', () => {
	// Security layer OFF + kill switch ON — the rollback lever must still work.
	const config = resolveSafariSecurityConfig({ QASE_SAFARI_SECURITY_ENABLED: 'false', QASE_SAFARI_KILL_SWITCH: 'true' });
	assert.equal(config.enabled, false);
	assert.equal(config.killSwitch, true);
	const killSwitch = createSafariKillSwitch({ getEnabled: () => config.killSwitch });
	assert.notEqual(killSwitch.checkDisabled('interaction-run'), null);
});

test('SAF-DOM-1417: gateRunServiceOnKillSwitch passes through trigger and accepts string service names', () => {
	const killSwitch = createSafariKillSwitch({ getEnabled: () => true });
	const gated = gateRunServiceOnKillSwitch('snapshot-run', { killSwitch, trigger: 'phase-05-snapshot' });
	assert.equal(gated.trigger, 'phase-05-snapshot');
	const byName = gateRunServiceOnKillSwitch('interaction-run', { killSwitch });
	assert.equal(byName.trigger, 'interaction-run');
	// No kill switch attached → null (caller proceeds).
	assert.equal(gateRunServiceOnKillSwitch('any', { killSwitch: null }), null);
});

test('SAF-DOM-1418: recordConfigChange audits the lever change (config.change §3.9)', async () => {
	const store = fakeRunStore();
	const audit = createSafariAuditLog({ runStore: store, logger: fakeLogger() });
	const killSwitch = createSafariKillSwitch({ getEnabled: () => true, auditLog: audit });
	const result = await killSwitch.recordConfigChange('admin-7', { from: false, to: true });
	assert.equal(result.stored, true);
	const [row] = audit.list();
	assert.equal(row.action, 'config.change');
	assert.equal(row.userId, 'admin-7');
	assert.ok(row.details.lever === 'QASE_SAFARI_KILL_SWITCH');
	assert.equal(row.details.from, false);
	assert.equal(row.details.to, true);
	// Without an audit log attached → null, never a throw.
	const bare = createSafariKillSwitch({});
	assert.equal(await bare.recordConfigChange('admin-7'), null);
});

test('SAF-DOM-1419: disabled envelope is a pure function and Chrome paths never import this module', () => {
	const envelope = safariDisabledResult('a11y-run');
	assert.equal(envelope.status, 'disabled');
	assert.equal(envelope.data, null);
	// Chrome execution is served by server/functional/ + Playwright chromium —
	// grep-level proof lives in the review gate; here we assert the module
	// contract: nothing in this module references chromium or Playwright.
	const fs = require('node:fs');
	const source = fs.readFileSync(new URL('./killSwitch.js', import.meta.url), 'utf8');
	assert.ok(!source.includes('chromium'));
	assert.ok(!source.includes('playwright'));
});

// ---------------------------------------------------------------------------
// integration: config → kill switch → audit (the #24097 wiring shape)
// ---------------------------------------------------------------------------

test('SAF-DOM-1420: full wiring — env kill switch gates a run service and audits the change', async () => {
	const store = fakeRunStore();
	const audit = createSafariAuditLog({ runStore: store, logger: fakeLogger() });
	const config = resolveSafariSecurityConfig({ QASE_SAFARI_KILL_SWITCH: 'true' });
	const killSwitch = createSafariKillSwitch({ getEnabled: () => config.killSwitch, auditLog: audit });
	// A run service consults the gate at its connect stage:
	const gate = gateRunServiceOnKillSwitch('interaction-run', { killSwitch, trigger: 'phase-14-drill' });
	assert.equal(gate.status, 'disabled');
	assert.equal(gate.data, null);
	await killSwitch.recordConfigChange('user-212', { to: true });
	const [row] = audit.list();
	assert.equal(row.action, 'config.change');
	assert.equal(store.committed.length, 1, 'one committed audit row for the change');
});

// ---------------------------------------------------------------------------
// persistence honesty: audit rows land in the REAL local backend shape
// ---------------------------------------------------------------------------

test('SAF-DOM-1421: audit rows land in the real .qase local backend (safari-audit kind, on disk)', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'qase-audit-'));
	try {
		const { createSafariAuditLog: make } = await import('./auditLog.js');
		// Local phase-state convention: a runStore.commit that writes JSON to disk.
		const store = {
			async commit(session, kind, payload) {
				const file = path.join(dir, `${kind}.json`);
				await import('node:fs/promises').then((fs) => fs.writeFile(file, JSON.stringify(payload, null, 2)));
				return { ok: true };
			},
		};
		const audit = make({ runStore: store, logger: fakeLogger() });
		await audit.record({ action: 'session.created', userId: 'user-1', sessionId: 'sess-1' });
		const raw = await readFile(path.join(dir, 'safari-audit.json'), 'utf8');
		const parsed = JSON.parse(raw);
		assert.equal(parsed.audit.action, 'session.created');
		assert.equal(parsed.audit.userId, 'user-1');
		assert.ok(parsed.audit.timestamp);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// env gate wiring — SAF-DOM-1422..1424 (the five Safari run services)
// ---------------------------------------------------------------------------

test('SAF-DOM-1422: envKillSwitchGate reads the env at run time (a live env change flips the gate)', async () => {
	const { envKillSwitchGate } = await import('./killSwitch.js');
	assert.equal(await envKillSwitchGate('any-run'), null, 'switch off by default');
	process.env.QASE_SAFARI_KILL_SWITCH = 'true';
	try {
		const gate = await envKillSwitchGate('snapshot-run');
		assert.equal(gate.status, 'disabled');
		assert.equal(gate.data, null);
		assert.equal(gate.trigger, 'snapshot-run');
	} finally {
		delete process.env.QASE_SAFARI_KILL_SWITCH;
	}
	assert.equal(await envKillSwitchGate('any-run'), null, 'gate is lazy per call, not cached');
});

test('SAF-DOM-1423: the snapshot run service returns the honest disabled envelope before ANY connect', async () => {
	const { createSafariSnapshotRunService } = await import('./snapshotRunService.js');
	const calls = [];
	const manager = {
		isAlive: () => { calls.push('isAlive'); return false; },
		connect: async () => { calls.push('connect'); return { status: 'environment_not_available', reason: 'no endpoint' }; },
		quit: async () => { calls.push('quit'); return { ok: true }; },
	};
	const service = createSafariSnapshotRunService({
		webDriverManager: manager,
		sessionManager: {
			create: async () => { calls.push('session.create'); return {}; },
			sweepOrphaned: async () => { calls.push('session.sweep'); return { swept: 0 }; },
		},
		runStore: { commit: async () => { calls.push('commit'); return {}; } },
		artifactStore: { save: async () => { calls.push('save'); return {}; } },
		logger: fakeLogger(),
	});
	process.env.QASE_SAFARI_KILL_SWITCH = 'true';
	try {
		const result = await service.run({ targetUrl: 'https://example.com', identity: { runId: 'r1', projectId: 'p1' } });
		assert.equal(result.ok, false);
		assert.equal(result.status, 'disabled');
		assert.equal(result.data, null);
		assert.ok(result.reason.includes('QASE_SAFARI_KILL_SWITCH'));
		assert.deepEqual(calls, [], 'no connection, no session, no sweep/quit, no persistence — nothing side-effected');
	} finally {
		delete process.env.QASE_SAFARI_KILL_SWITCH;
	}
});

test('SAF-DOM-1424: the interaction run service is disabled the same way (Chrome paths untouched)', async () => {
	const { createSafariInteractionRunService } = await import('./interactionRunService.js');
	const calls = [];
	const service = createSafariInteractionRunService({
		webDriverManager: { isAlive: () => { calls.push('isAlive'); return true; }, connect: async () => { calls.push('connect'); return { status: 'initialized' }; }, execute: async (label) => { calls.push(`execute:${label}`); return { ok: true }; } },
		sessionManager: { create: async () => { calls.push('session.create'); return {}; } },
		runStore: { commit: async () => { calls.push('commit'); return {}; } },
		artifactStore: { save: async () => { calls.push('save'); return {}; } },
		logger: fakeLogger(),
	});
	process.env.QASE_SAFARI_KILL_SWITCH = 'true';
	try {
		const result = await service.run({ targetUrl: 'https://example.com', identity: { runId: 'r1', projectId: 'p1' }, tests: [] });
		assert.equal(result.status, 'disabled');
		assert.equal(result.data, null);
		assert.deepEqual(calls, [], 'kill switch precedes the enabled-gate and the connect');
	} finally {
		delete process.env.QASE_SAFARI_KILL_SWITCH;
	}
	// Injected gate variant: options.killSwitch wins over the (now off) env key.
	const disabledResult = safariDisabledResult('interaction-run');
	const gated = createSafariInteractionRunService({
		webDriverManager: { isAlive: () => true, connect: async () => ({ status: 'initialized' }), execute: async () => ({ ok: true }) },
		sessionManager: { create: async () => ({}) },
		runStore: { commit: async () => ({}) },
		artifactStore: { save: async () => ({}) },
		logger: fakeLogger(),
		killSwitch: { checkDisabled: () => disabledResult, isDisabled: () => true },
	});
	const injected = await gated.run({ targetUrl: 'https://example.com', identity: { runId: 'r2', projectId: 'p1' }, tests: [] });
	assert.equal(injected.status, 'disabled');
});
