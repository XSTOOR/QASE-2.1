import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { createFounderRunState } from './founder/engine.js';
import { runTurn } from './agent.js';

test('hybrid durable events are written before publication and filesystem failures propagate', async t => {
  const originalDirectory = process.cwd(); const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-hybrid-store-'));
  t.after(async () => { process.chdir(originalDirectory); await fs.rm(directory, { recursive: true, force: true }); });
  process.chdir(directory);
  const store = await import(`./store.js?hybrid-durable=${Date.now()}`);
  const session = store.createSession('Hybrid durable fixture', { qaExecutionMode: 'hybrid' });
  session.hybrid = { version: 1, actions: [{ id: 'receipt', status: 'running' }] };
  let seenDurable = false;
  store.bus.on(session.id, () => { seenDurable = true; });
  store.emit(session, 'hybrid.state', {}, { durable: true });
  const saved = JSON.parse(await fs.readFile(path.join(directory, '.qase', 'sessions.json'), 'utf8'));
  assert.equal(saved[0].hybrid.actions[0].id, 'receipt'); assert.equal(seenDurable, true);
  await fs.rename(path.join(directory, '.qase'), path.join(directory, 'history-backup'));
  await fs.writeFile(path.join(directory, '.qase'), 'fixture obstructing directory creation');
  assert.throws(() => store.emit(session, 'hybrid.state', {}, { durable: true }));
});

test('explicit checkpoint includes unannounced edits even when the session was cached', async t => {
  const previous = process.cwd();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-store-flush-'));
  t.after(async () => { process.chdir(previous); await fs.rm(directory, { recursive: true, force: true }); });
  process.chdir(directory);
  const store = await import('./store.js?flush=' + randomUUID());
  const session = store.createSession('Before the edit');
  store.flushSessions({ strict: true });
  session.title = 'After the edit';
  store.flushSessions();
  const saved = JSON.parse(await fs.readFile(path.join(directory, '.qase', 'sessions.json'), 'utf8'));
  assert.equal(saved.find(item => item.id === session.id).title, session.title);
});

test('Windows session checkpoints retry a brief atomic replacement lock', { skip: process.platform !== 'win32' }, async t => {
  const before = process.cwd();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-store-replace-'));
  t.after(async () => { process.chdir(before); await fs.rm(directory, { recursive: true, force: true }); });
  process.chdir(directory);
  const store = await import(`./store.js?replacement-retry=${Date.now()}`);
  const session = store.createSession('Atomic replacement fixture');
  store.flushSessions({ strict: true });
  const destination = path.join(directory, '.qase', 'sessions.json');
  const original = fsSync.renameSync;
  let attempts = 0;
  const rename = t.mock.method(fsSync, 'renameSync', (source, target) => {
    if (target === destination && ++attempts <= 2) throw Object.assign(new Error('Sharing violation'), { code: 'EPERM', syscall: 'rename' });
    return original(source, target);
  });
  syncBuiltinESMExports();
  try {
    session.title = 'Saved after the lock cleared';
    store.flushSessions({ strict: true });
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(attempts, 3);
  assert.equal(JSON.parse(await fs.readFile(destination, 'utf8'))[0].title, session.title);
});

test('local Founder project state writes and reloads from its resolved state directory', async t => {
	const originalDirectory = process.cwd();
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-founder-project-store-'));
	t.after(async () => { process.chdir(originalDirectory); await fs.rm(directory, { recursive: true, force: true }); });
	process.chdir(directory);
	const store = await import(`./store.js?founder-project=${Date.now()}`);
	const state = { schemaVersion: 1, ownerUserId: 'test-owner', recommendationSet: { recommendations: [{ id: 'rec-1' }] } };
	store.writeFounderProjectState(state);
	assert.deepEqual(store.loadFounderProjectState(), state);
	assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, '.qase', 'founder-project-state.json'), 'utf8')), state);
});

test('local Founder updates serialize, roll back failed writes and preserve corrupt data for recovery', async t => {
	const originalDirectory = process.cwd(), directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-founder-atomic-'));
	t.after(async () => { process.chdir(originalDirectory); await fs.rm(directory, { recursive: true, force: true }); });
	process.chdir(directory);
	const store = await import(`./store.js?founder-atomic=${Date.now()}`);
	await Promise.all(Array.from({ length: 8 }, () => store.updateFounderProjectState(async state => ({ count: (state?.count ?? 0) + 1 }))));
	assert.equal(store.loadFounderProjectState().count, 8);
	await assert.rejects(store.updateFounderProjectState(() => { throw new Error('Do not commit'); }), /Do not commit/);
	assert.equal(store.loadFounderProjectState().count, 8);
	const file = path.join(directory, '.qase', 'founder-project-state.json'); await fs.writeFile(file, '{corrupt');
	await assert.rejects(store.updateFounderProjectState(() => ({ count: 0 })), SyntaxError);
	assert.equal(await fs.readFile(file, 'utf8'), '{corrupt');
});


test('local JSON persistence round-trips token usage for a completed run', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-token-store-test-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const first = await import(`./store.js?token-write=${Date.now()}`);
	const session = first.createSession('Token counted run');
	const usage = {
		inputTokens: 15_000,
		outputTokens: 3_500,
		totalTokens: 18_500,
		cachedInputTokens: 900,
		estimated: false,
		updatedAt: 1_786_896_000_000
	};
	session.tokenUsage = usage;
	first.emit(session, 'usage', { usage });
	first.flushSessions();

	const second = await import(`./store.js?token-read=${Date.now()}`);
	second.loadSessions();
	const restored = second.getSession(session.id);
	assert.deepEqual(restored.tokenUsage, usage);
	assert.deepEqual(second.listSessions()[0].tokenUsage, usage);
	second.flushSessions();
});

test('listSessions summaries carry plan progress alongside usage totals', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-plan-store-test-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const store = await import(`./store.js?plan=${Date.now()}`);

	const planned = store.createSession('Partially planned run');
	planned.todos = [
		{ text: 'Load the page', status: 'completed' },
		{ text: 'Check the form', status: 'completed' },
		{ text: 'Check the footer', status: 'pending' },
		{ text: 'Verify navigation', status: 'in_progress' }
	];
	planned.report = { verdict: 'blocked', summary: 'Credentials were unavailable.' };
	store.emit(planned, 'todos', { todos: planned.todos });
	const empty = store.createSession('Idle run');
	const partialHybrid = store.createSession('Hybrid with finding and gaps', { qaExecutionMode: 'hybrid' });
	partialHybrid.report = { verdict: 'fail', notCovered: ['Unexecuted workflow'] };
	const quality = store.createSession('Blocked quality assessment');
	quality.mode = 'sqa';
	quality.status = 'done';
	quality.sqa = { assessment: { verdict: 'blocked' } };

	const summary = Object.fromEntries(store.listSessions().map(entry => [entry.title, entry]));
	assert.equal(summary['Partially planned run'].todoTotal, 4);
	assert.equal(summary['Partially planned run'].todoCompleted, 2);
	assert.equal(summary['Partially planned run'].reportVerdict, 'blocked');
	assert.equal(summary['Idle run'].todoTotal, 0);
	assert.equal(summary['Idle run'].todoCompleted, 0);
	assert.equal(summary['Hybrid with finding and gaps'].coverageIncomplete, true);
	assert.equal(summary['Blocked quality assessment'].sqaVerdict, 'blocked');
	assert.equal(summary['Blocked quality assessment'].sqa, undefined, 'List summaries must not include full assessment/evidence data.');
	store.flushSessions();
});

test('local deletion aborts and disposes the existing live record without recreating it', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-store-test-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const store = await import(`./store.js?isolated=${Date.now()}`);
	const session = store.createSession('Deletion cleanup');
	const calls = [];
	const record = store.liveFor(session.id);
	record.controller = { abort: () => calls.push('abort') };
	record.dispose = () => calls.push('dispose');

	assert.equal(store.deleteSession(session.id), true);
	assert.deepEqual(calls, ['abort', 'dispose']);
	assert.equal(store.peekLive(session.id), undefined);
	assert.equal(store.deleteSession(session.id), false);
	store.flushSessions();
});

test('local JSON persistence round-trips Founder Mode independently from QA and SQA', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-founder-store-test-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const first = await import(`./store.js?founder-write=${Date.now()}`);
	const session = first.createSession('Founder — Example');
	session.mode = 'founder';
	session.founder = createFounderRunState({ targetUrl: 'https://example.test/', name: 'Example', brief: { stage: 'early', goals: 'Validate demand' } });
	first.emit(session, 'founder.created');
	first.flushSessions();

	const second = await import(`./store.js?founder-read=${Date.now()}`);
	second.loadSessions();
	const restored = second.getSession(session.id);
	assert.equal(restored.mode, 'founder');
	assert.equal(restored.founder.scope.target.name, 'Example');
	assert.equal(restored.founder.scope.productContext.stage, 'early');
	assert.equal(restored.founder.brief.goals, 'Validate demand');
	assert.equal(restored.founder.version, 2, 'engine state is stored as is');
	assert.equal(restored.sqa, undefined);
	assert.equal(second.listSessions()[0].mode, 'founder');
	second.flushSessions();
});

test('local run creation binds a Drytis integration without storing submitted source content', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-drytis-store-test-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const store = await import(`./store.js?drytis=${Date.now()}`);
	const id = 'fe25868f-45f3-45cc-84a5-69fec3c42de1';
	const session = store.createSession('Drytis project', {
		id,
		targetUrl: 'https://preview.example.test/',
		findings: [{ id: 'a2c92a2f-b571-4f0d-9a6b-58be04c0afca', title: 'Static issue' }],
		drytisIntegration: {
			schemaVersion: '2026-08-1',
			externalReviewId: id,
			snapshotSha256: `sha256:${'a'.repeat(64)}`
		}
	});
	assert.equal(session.id, id);
	assert.equal(session.targetUrl, 'https://preview.example.test/');
	assert.equal(session.findings.length, 1);
	assert.equal(session.drytisIntegration.externalReviewId, id);
	assert.throws(() => store.createSession('Duplicate', { id }), error => error.code === 'QASE_RUN_ID_CONFLICT');
	store.flushSessions();

	const serialized = await fs.readFile(path.join(isolatedDirectory, '.qase', 'sessions.json'), 'utf8');
	assert.doesNotMatch(serialized, /sourceSnapshot|fileContent|submitted source/i);
	const restoredStore = await import(`./store.js?drytis-read=${Date.now()}`);
	restoredStore.loadSessions();
	assert.deepEqual(restoredStore.getSession(id).drytisIntegration, session.drytisIntegration);
	restoredStore.flushSessions();
});

test('a reload after a mid-tool crash fails the orphaned running activity instead of stranding publish', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-stale-activity-store-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const first = await import(`./store.js?stale-write=${Date.now()}`);
	const session = first.createSession('Interrupted mid browser_click');
	session.targetUrl = 'https://example.test';
	session.status = 'running';
	session.activities = [
		{ id: 'done-open', ts: 1, status: 'done', toolName: 'browser_open' },
		{ id: 'call_stuck', ts: 2, status: 'running', toolName: 'browser_click', label: 'Clicked', detail: 'Share Meeting Link' }
	];
	first.emit(session, 'status', { status: 'running' });
	first.flushSessions();

	const second = await import(`./store.js?stale-read=${Date.now()}`);
	second.loadSessions();
	const restored = second.getSession(session.id);
	assert.equal(restored.status, 'interrupted', 'mid-run session becomes interrupted');
	assert.equal(restored.interruptedFromRun, true, 'active execution qualifies for auto-resume');
	const stuck = restored.activities.find(activity => activity.id === 'call_stuck');
	const settled = restored.activities.find(activity => activity.id === 'done-open');
	assert.equal(stuck.status, 'failed');
	assert.match(stuck.error, /Interrupted by a server restart/);
	assert.equal(settled.status, 'done', 'finished activities are untouched');
	second.flushSessions();
});

test('a reload while awaiting approval preserves the question instead of interrupting the run', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-waiting-store-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const first = await import(`./store.js?waiting-write=${Date.now()}`);
	const session = first.createSession('Approval required');
	session.status = 'awaiting_input';
	session.pendingQuestion = { toolCallId: 'ask-1', question: 'May I join the live meeting?' };
	session.secretNames = ['QA_PASSWORD'];
	session.activities = [{ id: 'orphaned', status: 'running', toolName: 'browser_click' }];
	first.emit(session, 'status', { status: 'awaiting_input' });
	first.flushSessions();

	const second = await import(`./store.js?waiting-read=${Date.now()}`);
	second.loadSessions();
	const restored = second.getSession(session.id);
	assert.equal(restored.status, 'awaiting_input');
	assert.deepEqual(restored.pendingQuestion, session.pendingQuestion);
	assert.deepEqual(restored.secretNames, [], 'ephemeral vault names are still cleared');
	assert.equal(restored.activities[0].status, 'failed', 'orphaned activity is reconciled');
	assert.equal(restored.interruptedFromRun, false);
	second.flushSessions();
});

test('session persistence is not blocked by a stale PID temp directory', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-temp-collision-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	await fs.mkdir(path.join(isolatedDirectory, '.qase', `sessions.json.tmp-${process.pid}`), { recursive: true });
	const store = await import(`./store.js?temp-collision=${Date.now()}`);
	const session = store.createSession('Must persist despite stale temp path');
	store.flushSessions();
	const persisted = JSON.parse(await fs.readFile(path.join(isolatedDirectory, '.qase', 'sessions.json'), 'utf8'));
	assert.equal(persisted.some(candidate => candidate.id === session.id), true);
});

test('setStatus records the first run start and keeps it across turns', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-run-started-store-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const store = await import(`./store.js?run-started=${Date.now()}`);
	const session = store.createSession('Timer anchor');

	assert.equal(session.runStartedAt, undefined, 'no anchor before the first run');
	store.setStatus(session, 'idle');
	assert.equal(session.runStartedAt, undefined, 'idle does not anchor a run');

	const before = Date.now();
	store.setStatus(session, 'running');
	const anchor = session.runStartedAt;
	assert.equal(typeof anchor, 'number', 'first running status anchors the timer');
	assert.ok(anchor >= before && anchor <= Date.now());

	// Pause for input and resume: still the same anchor, not a second clock.
	store.setStatus(session, 'awaiting_input');
	store.setStatus(session, 'running');
	assert.equal(session.runStartedAt, anchor, 'resumed turns reuse the original start');

	store.flushSessions();
	const restored = await import(`./store.js?run-started-read=${Date.now()}`);
	restored.loadSessions();
	assert.equal(restored.getSession(session.id).runStartedAt, anchor, 'anchor survives persistence');
	restored.flushSessions();
});

test('pilot cohort is persisted on the session and survives a reload', async t => {
	const originalDirectory = process.cwd();
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-cohort-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(directory, { recursive: true, force: true });
	});
	process.chdir(directory);
	const first = await import(`./store.js?cohort-write=${Date.now()}`);
	const pilot = first.createSession('Pilot cohort', { cohort: 'pilot' });
	const developer = first.createSession('Developer cohort', {});
	assert.equal(pilot.cohort, 'pilot', 'cohort=pilot stored from create options');
	assert.equal(developer.cohort, undefined, 'non-pilot sessions carry no cohort');
	first.flushSessions();
	const restored = await import(`./store.js?cohort-read=${Date.now()}`);
	restored.loadSessions();
	assert.equal(restored.getSession(pilot.id).cohort, 'pilot', 'cohort survives persistence');
	assert.equal(restored.getSession(developer.id).cohort, undefined);
	restored.flushSessions();
});

test('session history is persisted with owner-only permissions', async t => {
	if (process.platform === 'win32') { t.skip('POSIX permission bits are not enforced by Windows; Linux CI verifies mode 0600.'); return; }
	const originalDirectory = process.cwd();	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-session-mode-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const store = await import(`./store.js?mode=${Date.now()}`);
	store.createSession('Private history');
	store.flushSessions();
	const metadata = await fs.stat(path.join(isolatedDirectory, '.qase', 'sessions.json'));
	assert.equal(metadata.mode & 0o777, 0o600);
});

test('finding statuses validate, default to open, and persist through reload', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-finding-status-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const store = await import(`./store.js?status-write=${Date.now()}`);
	assert.deepEqual(store.FINDING_STATUSES, ['open', 'in_progress', 'fixed', 'wont_fix']);
	assert.equal(store.isFindingStatus('fixed'), true);
	assert.equal(store.isFindingStatus('closed'), false);

	const legacy = { id: randomUUID(), ts: 1234, severity: 'high', title: 'Legacy bug', actual: 'boom' };
	const normalized = store.normalizeFindingStatus(legacy);
	assert.equal(normalized.status, 'open');
	assert.equal(normalized.statusTs, 1234);
	assert.equal(normalized.statusNote, '');
	assert.equal(legacy.status, undefined, 'normalize must not mutate the input');

	const session = store.createSession('Status persistence', { findings: [legacy] });
	assert.equal(session.findings[0].status, 'open');

	const updated = store.setFindingStatus(session, legacy.id, { status: 'in_progress', note: '  triaged by owner  ' });
	assert.equal(updated.status, 'in_progress');
	assert.equal(updated.statusNote, 'triaged by owner');
	assert.ok(updated.statusTs >= 1235);

	assert.throws(() => store.setFindingStatus(session, legacy.id, { status: 'closed' }),
		error => error.code === 'QASE_FINDING_STATUS_INVALID');
	assert.throws(() => store.setFindingStatus(session, randomUUID(), { status: 'fixed' }),
		error => error.code === 'QASE_FINDING_NOT_FOUND');
	assert.throws(() => store.setFindingStatus(session, legacy.id, { status: 'fixed', note: 'x'.repeat(501) }),
		error => error.code === 'QASE_FINDING_STATUS_INVALID');

	store.flushSessions();
	const reloaded = await import(`./store.js?status-read=${Date.now()}`);
	reloaded.loadSessions();
	const restored = reloaded.getSession(session.id);
	assert.equal(restored.findings[0].status, 'in_progress');
	assert.equal(restored.findings[0].statusNote, 'triaged by owner');

	// An empty note string clears the stored note.
	reloaded.setFindingStatus(restored, restored.findings[0].id, { status: 'fixed', note: '' });
	assert.equal(restored.findings[0].statusNote, '');
});

test('aggregateFindings filters by owner, composes filters, and sorts severity-first', async t => {
	const originalDirectory = process.cwd();
	const isolatedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-aggregate-findings-'));
	t.after(async () => {
		process.chdir(originalDirectory);
		await fs.rm(isolatedDirectory, { recursive: true, force: true });
	});
	process.chdir(isolatedDirectory);
	const store = await import(`./store.js?aggregate=${Date.now()}`);
	const ownerA = randomUUID();
	const ownerB = randomUUID();

	const runA = store.createSession('Run A', { ownerUserId: ownerA });
	runA.targetUrl = 'https://shop.test';
	runA.findings = [
		{ id: randomUUID(), ts: 100, severity: 'medium', title: 'Cart icon misaligned', category: 'ui', url: 'https://shop.test/cart', actual: 'off by 2px' },
		{ id: randomUUID(), ts: 200, severity: 'critical', title: 'Checkout 500', category: 'checkout', url: 'https://shop.test/checkout', actual: 'server error' },
		{ id: randomUUID(), ts: 300, severity: 'critical', title: 'Payment double charge', category: 'checkout', url: 'https://shop.test/pay', actual: 'charged twice' },
		{ id: randomUUID(), ts: 400, severity: 'low', title: 'Old copyright', category: 'footer', url: 'https://shop.test/', actual: 'stale year' }
	].map(store.normalizeFindingStatus);
	store.setFindingStatus(runA, runA.findings[2].id, { status: 'fixed' });
	store.setFindingStatus(runA, runA.findings[3].id, { status: 'wont_fix' });

	const runB = store.createSession('Run B', { ownerUserId: ownerA });
	runB.targetUrl = 'https://blog.test';
	runB.findings = [
		{ id: randomUUID(), ts: 500, severity: 'high', title: 'Broken pagination', category: 'nav', url: 'https://blog.test/2', actual: 'empty list' }
	].map(store.normalizeFindingStatus);

	const runOther = store.createSession('Run B-owner', { ownerUserId: ownerB });
	runOther.findings = [
		{ id: randomUUID(), ts: 600, severity: 'critical', title: 'Not mine', category: 'x', url: 'https://other.test', actual: 'nope' }
	].map(store.normalizeFindingStatus);

	const sqa = store.createSession('SQA run', { ownerUserId: ownerA });
	sqa.mode = 'sqa';

	const all = store.aggregateFindings({ ownerUserId: ownerA });
	assert.equal(all.length, 5, 'ownerA sees only own QA findings (SQA skipped)');
	assert.equal(all.some(row => row.title === 'Not mine'), false);
	assert.equal(all.find(row => row.title === 'Checkout 500').actual, 'server error', 'detail fields travel with rows');

	const sevOrder = all.map(row => row.severity);
	assert.deepEqual(sevOrder, ['critical', 'critical', 'high', 'medium', 'low'], 'severity-major, newest first within severity');
	assert.deepEqual(all.filter(row => row.severity === 'critical').map(row => row.ts), [300, 200]);

	const fixed = store.aggregateFindings({ ownerUserId: ownerA, status: 'fixed' });
	assert.deepEqual(fixed.map(row => row.title), ['Payment double charge']);

	const composed = store.aggregateFindings({ ownerUserId: ownerA, status: 'open', severity: 'critical', runId: runA.id });
	assert.deepEqual(composed.map(row => row.title), ['Checkout 500']);

	const search = store.aggregateFindings({ ownerUserId: ownerA, search: 'CHECKOUT' });
	assert.equal(search.length, 2, 'case-insensitive match across title/category/url');
	const unicode = store.aggregateFindings({ ownerUserId: ownerA, search: 'PAYMENT' });
	assert.equal(unicode.length, 1);

	const limited = store.aggregateFindings({ ownerUserId: ownerA, limit: 2 });
	assert.equal(limited.length, 2);

	assert.deepEqual(store.aggregateFindings({ ownerUserId: randomUUID() }), []);
	assert.throws(() => store.aggregateFindings({ status: 'closed' }),
		error => error.code === 'QASE_FINDING_STATUS_INVALID');
	assert.throws(() => store.aggregateFindings({ severity: 'blocker' }),
		error => error.code === 'QASE_FINDING_SEVERITY_INVALID');
});

test('the bug backlog covers QA bugs, compliance gaps and Founder do-now items, filterable by source', async () => {
	const { aggregateSessionFindings, normalizeFindingStatus, FINDING_SOURCES } = await import('./store.js');
	const owner = randomUUID();
	const run = (mode, title, severity, ts) => ({ id: randomUUID(), mode, ownerUserId: owner, title: `${mode} run`, findings: [normalizeFindingStatus({ id: randomUUID(), ts, severity, title })] });
	const sessions = [
		run('qa', 'Checkout 500', 'critical', 1),
		run('sqa', 'COPPA consent missing', 'high', 2),
		run('founder', 'Do now: publish pricing', 'high', 3),
		{ ...run('qa', 'other owner', 'critical', 4), ownerUserId: randomUUID() },
		{ id: randomUUID(), mode: 'matrix', ownerUserId: owner, findings: [normalizeFindingStatus({ id: randomUUID(), ts: 5, severity: 'low', title: 'not a backlog mode' })] }
	];
	assert.deepEqual(FINDING_SOURCES, ['qa', 'sqa', 'founder']);
	const all = aggregateSessionFindings(sessions, { ownerUserId: owner });
	assert.deepEqual(all.map(row => [row.source, row.title]), [['qa', 'Checkout 500'], ['founder', 'Do now: publish pricing'], ['sqa', 'COPPA consent missing']]);
	assert.deepEqual(aggregateSessionFindings(sessions, { ownerUserId: owner, source: 'sqa' }).map(row => row.title), ['COPPA consent missing']);
	assert.deepEqual(aggregateSessionFindings(sessions, { ownerUserId: owner, source: 'founder' }).map(row => row.title), ['Do now: publish pricing']);
	assert.throws(() => aggregateSessionFindings(sessions, { source: 'matrix' }), { code: 'QASE_FINDING_SOURCE_INVALID' });
});
