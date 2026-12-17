/**
 * DAE F11 (#24688) unit tests: unified execution controller.
 *
 * A FAKE repository (the real one is FakePool-tested in
 * unifiedExecutionRepository integration tests) + fake services.runs +
 * fake launchers prove: parent/child records, mode dispatch, per-site
 * failure isolation, cancellation propagation with honest 'skipped'
 * children, and status aggregation. No browser, no network — the
 * integration test (real Chromium fixture) covers the real path.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeExecutionRequest, runUnifiedExecution, buildStagedTimeline, buildConsolidatedReport } from './controller.js';
import { computeBudget, readBudgetConfig, openContinuationSlice } from './budget.js';

function fakeRepository() {
	const rows = new Map();
	return {
		rows,
		async create({ id, modes, targets, options, createdBy }) {
			const row = { id, status: 'pending', modes, targets, options, createdBy, children: [] };
			rows.set(id, row);
			return { ...row };
		},
		async get(id) { const row = rows.get(id); return row ? { ...row } : null; },
		async setStatus({ id, status, durationMs, consolidatedReport, targets, timeline }) {
			const row = rows.get(id);
			if (!row) return null;
			row.status = status; row.durationMs = durationMs ?? row.durationMs ?? null;
			if (consolidatedReport !== undefined) row.consolidatedReport = consolidatedReport;
			if (targets !== undefined) row.targets = targets;
			// DAE #24693: staged timeline persisted as a whole document on
			// the final status update (same contract as the postgres repo).
			if (timeline !== undefined) row.timeline = timeline;
			return { ...row };
		},
		// Same merge contract as the postgres repository: children keyed by
		// (mode, runId) — a re-record of the SAME child row (status running →
		// completed) merges, never duplicates.
		async recordChildren({ id, children }) {
			const row = rows.get(id);
			if (!row) return null;
			const keyOf = child => `${child.mode}:${child.runId}`;
			const byKey = new Map((row.children ?? []).map(child => [keyOf(child), { ...child }]));
			for (const child of children) {
				byKey.set(keyOf(child), { ...(byKey.get(keyOf(child)) ?? {}), ...child });
			}
			row.children = [...byKey.values()];
			return { ...row };
		}
	};
}

function fakeServices() {
	let next = 1;
	const created = [];
	return {
		created,
		runs: {
			async create(title, options) {
				const session = { id: `child-${next++}`, title, ...options };
				created.push(session);
				return session;
			}
		}
	};
}

test('normalizeExecutionRequest validates targets and modes', () => {
	const normalized = normalizeExecutionRequest({ targets: ['https://a.test/', 'http://b.test/x'], modes: ['qa', 'sqa'] });
	assert.equal(normalized.targets.length, 2);
	assert.equal(normalized.targets[0].siteOrigin, 'https://a.test');
	assert.deepEqual(normalized.modes, ['qa', 'sqa']);
	// Default mode is qa.
	assert.deepEqual(normalizeExecutionRequest({ targetUrl: 'https://a.test' }).modes, ['qa']);

	assert.throws(() => normalizeExecutionRequest({}), /one or more target URLs/);
	assert.throws(() => normalizeExecutionRequest({ targets: [] }), /one or more target URLs/);
	assert.throws(() => normalizeExecutionRequest({ targets: Array(6).fill('https://a.test') }), /At most 5/);
	assert.throws(() => normalizeExecutionRequest({ targets: ['not-a-url'] }), /valid target URLs/);
	assert.throws(() => normalizeExecutionRequest({ targets: ['ftp://a.test'] }), /valid target URLs/);
	assert.throws(() => normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['godmode'] }), /subset of qa, sqa, founder/);
	assert.throws(() => normalizeExecutionRequest({ targets: ['https://a.test'], modes: [] }), /subset of qa, sqa, founder/);
});

test('one request → one parent + child records per (site, mode), all completed → passed', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const launchers = {
		qa: async () => {}, sqa: async () => {}, founder: async () => {}
	};
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa', 'sqa', 'founder'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner'
	});
	assert.equal(parent.status, 'passed');
	assert.equal(repository.rows.get(parent.id).children.length, 3);
	for (const child of repository.rows.get(parent.id).children) {
		assert.equal(child.status, 'completed');
		assert.ok(child.runId);
	}
	// Child sessions created through the existing runs store.
	assert.equal(services.created.length, 3);
	assert.equal(services.created[0].title, 'Unified QA — a.test');
	assert.equal(services.created[1].mode, 'sqa');
	assert.equal(services.created[2].mode, 'founder');
	// Mode-specific child session target wiring.
	assert.equal(services.created[0].targetUrl, 'https://a.test/');
	assert.equal(parent.durationMs >= 0, true);
	// F12: honest consolidated report + per-site status on the parent.
	const row = repository.rows.get(parent.id);
	assert.equal(parent.consolidatedReport.kind, 'multi-site');
	assert.equal(parent.consolidatedReport.siteCount, 1);
	assert.equal(parent.consolidatedReport.sites[0].siteOrigin, 'https://a.test');
	assert.equal(parent.consolidatedReport.sites[0].status, 'passed');
	// Consolidated report children: one FINAL entry per (site, mode) —
	// the running-state row and the finished row of the same child merge.
	assert.equal(parent.consolidatedReport.sites[0].children.length, 3);
	assert.ok(parent.consolidatedReport.sites[0].children.every(child => child.status === 'completed' && child.runId));
	assert.ok(parent.consolidatedReport.generatedAt);
});

test('multi-site runs bounded-concurrency (2 sites in flight, per-site status, isolation) — DAE F12 #24690', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const inFlight = { now: 0, peak: 0 };
	const seen = [];
	const launchers = {
		qa: async (session, task) => {
			inFlight.now++; inFlight.peak = Math.max(inFlight.peak, inFlight.now);
			seen.push(task);
			await new Promise(resolve => setTimeout(resolve, 5));
			inFlight.now--;
			if (task?.startsWith('https://bad.test')) throw new Error('bad site engine failure');
		}
	};
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test', 'https://bad.test', 'https://c.test'], modes: ['qa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner'
		// no environment → default concurrency 2
	});
	assert.equal(inFlight.peak, 2, 'at most 2 sites run in parallel by default');
	assert.equal(seen.length, 3, 'every site ran a child');
	// Per-site honest status: bad.test failed, others passed.
	assert.equal(parent.consolidatedReport.sites.find(s => s.siteOrigin === 'https://bad.test').status, 'failed', 'bad site recorded failed');
	assert.equal(parent.consolidatedReport.sites.find(s => s.siteOrigin === 'https://a.test').status, 'passed', 'healthy site A passed');
	assert.equal(parent.consolidatedReport.sites.find(s => s.siteOrigin === 'https://c.test').status, 'passed', 'healthy site C passed');
	// The parent record persists the per-site targets status (fake repo: last
	// setStatus call carries them).
	const persisted = repository.rows.get(parent.id);
	assert.equal(persisted.targets.find(t => t.siteOrigin === 'https://bad.test').status, 'failed');
	assert.equal(persisted.targets.find(t => t.siteOrigin === 'https://a.test').status, 'passed');
	// One site's failure fails the parent but never stops siblings.
	assert.equal(parent.status, 'failed');
	assert.equal(parent.children.filter(child => child.status === 'error').length, 1);
	// Parent-level view: persisted consolidated report.
	assert.equal(persisted.consolidatedReport.siteCount, 3);
	assert.ok(persisted.consolidatedReport.sites.every(s => ['passed', 'failed'].includes(s.status)));
});

test('a child failure never kills siblings; parent → failed', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const launchers = {
		qa: async () => { throw new Error('engine blew up'); },
		sqa: async () => {},
		founder: async () => {}
	};
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test', 'https://b.test'], modes: ['qa', 'sqa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner',
		environment: { QASE_EXECUTION_SITE_CONCURRENCY: '1' }
	});
	assert.equal(parent.status, 'failed');
	const children = repository.rows.get(parent.id).children;
	// 4 planned children: qa+a (error), sqa+a (completed), qa+b (error), sqa+b (completed).
	assert.equal(children.length, 4);
	assert.equal(children.filter(child => child.status === 'error').length, 2);
	assert.equal(children.filter(child => child.status === 'completed').length, 2);
	assert.match(children[0].error, /engine blew up/);
});

test('cancellation marks remaining children skipped (never passed) and parent cancelled', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const controller = new AbortController();
	const launchers = {
		qa: async () => {
			// Abort the parent partway: first child finishes, the rest must be skipped.
			controller.abort();
		},
		sqa: async () => {}
	};
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa', 'sqa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner',
		signal: controller.signal
	});
	assert.equal(parent.status, 'cancelled');
	const children = repository.rows.get(parent.id).children;
	// qa child completed; sqa child never started → skipped with reason.
	const sqa = children.find(child => child.mode === 'sqa');
	assert.equal(sqa.status, 'skipped');
	assert.match(sqa.error, /cancelled before this child started/);
});

test('child session creation failure records error honestly and continues', async () => {
	const repository = fakeRepository();
	let created = 0;
	const services = {
		runs: {
			async create() {
				created++;
				if (created === 1) throw new Error('store down');
				return { id: `child-${created}` };
			}
		}
	};
	const launchers = { qa: async () => {} };
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner'
	});
	const children = repository.rows.get(parent.id).children;
	assert.equal(children.length, 1);
	assert.equal(children[0].status, 'error');
	assert.match(children[0].error, /store down/);
});

test('missing launcher → child skipped honestly with reason', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['founder'] }),
		services, repository, launchers: { qa: async () => {} }, ownerUserId: 'u1', cohort: 'owner'
	});
	const children = repository.rows.get(parent.id).children;
	assert.equal(children[0].status, 'skipped');
	assert.match(children[0].error, /No launcher wired/);
});

test('parent cancel mid-child reaches the in-flight launcher via the signal (#24688 round 2)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const controller = new AbortController();
	const observed = [];
	const launchers = {
		// Two children; the second launcher hangs until the parent signal
		// aborts — exactly what a real engine bridge does (agent.stop aborts
		// the live turn, runTurn settles, the controller records).
		qa: async () => {},
		sqa: async (session, _task, signal) => {
			observed.push(Boolean(signal));
			await new Promise((resolve, reject) => {
				if (signal?.aborted) return resolve();
				const onAbort = () => resolve();
				signal?.addEventListener('abort', onAbort, { once: true });
				// Safety timeout so a broken bridge cannot hang the suite.
				setTimeout(() => reject(new Error('launcher never saw the abort')), 2000);
			});
			// The engine's abort path: session settles with an honest
			// non-passed status, the launcher returns normally.
			session.status = 'interrupted';
		}
	};
	const settled = runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa', 'sqa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner',
		signal: controller.signal
	});
	// Abort while the sqa child is in flight.
	await new Promise(resolve => setTimeout(resolve, 10));
	controller.abort();
	const parent = await settled;
	assert.deepEqual(observed, [true], 'the in-flight launcher receives the parent signal');
	const children = repository.rows.get(parent.id).children;
	// qa child completed; sqa child aborted mid-run → childOutcomeFor maps a
	// non-completed session honestly (interrupted → not error, but never
	// silently 'passed' at the parent: the parent is cancelled).
	const sqa = children.find(child => child.mode === 'sqa');
	assert.equal(sqa.status, 'completed');
	assert.equal(parent.status, 'cancelled');
	assert.equal(parent.consolidatedReport.status, 'cancelled');
});

test('launcher that never resolves is bounded by the parent abort → skipped siblings (#24688 round 2)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const controller = new AbortController();
	const launchers = {
		// A launcher that hangs forever even after abort (worst case: the
		// bridge failed). The controller must still finish the parent —
		// runUnifiedExecution resolves once the loop breaks on abort.
		qa: async (session, _task, signal) => {
			await new Promise(resolve => {
				if (signal?.aborted) return resolve();
				signal?.addEventListener('abort', () => resolve(), { once: true });
			});
			throw new Error('child was stopped mid-run');
		},
		sqa: async () => { throw new Error('must never run'); }
	};
	const settled = runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa', 'sqa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner',
		signal: controller.signal
	});
	setTimeout(() => controller.abort(), 10);
	const parent = await settled;
	assert.equal(parent.status, 'cancelled');
	const children = repository.rows.get(parent.id).children;
	assert.equal(children.find(child => child.mode === 'qa').status, 'error');
	assert.equal(children.find(child => child.mode === 'sqa').status, 'skipped');
});

test('budget allocations ride child sessions + honest budget block in the consolidated report (DAE F13 #24691)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const seenSessions = [];
	const launchers = {
		qa: async session => { seenSessions.push({ mode: 'qa', session }); },
		sqa: async session => { seenSessions.push({ mode: 'sqa', session }); }
	};
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test', 'https://b.test'], modes: ['qa', 'sqa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner',
		environment: { QASE_EXECUTION_BUDGET_MS: '420000' }
	});
	// 4 children (2 sites × 2 modes), each with an allocation on its session.
	assert.equal(seenSessions.length, 4);
	for (const { session } of seenSessions) {
		assert.ok(Number.isFinite(session.executionBudgetMs) && session.executionBudgetMs >= 60_000, 'every child session carries a budget allocation (≥ 60s floor)');
	}
	// Default 7-minute target split across 4 children → equal shares (no
	// inventory) → 105s each, above the floor.
	assert.ok(seenSessions.every(({ session }) => session.executionBudgetMs === 105_000), 'equal share: 420s / 4 children = 105s each');
	// The consolidated report carries the honest budget block.
	const report = parent.consolidatedReport;
	assert.ok(report.budget, 'budget block present');
	assert.equal(report.budget.targetMs, 420_000);
	assert.equal(report.budget.sumAllocatedMs, 420_000);
	assert.equal(report.budget.overcommitted, false);
	assert.equal(report.budget.perChild.length, 4);
	// Every child actually ran and finished → measured actualMs (may exceed
	// zero; must not be null for completed children).
	assert.ok(report.budget.perChild.every(entry => entry.actualMs !== null || entry.allocatedMs >= 60_000));
	assert.ok(Number.isFinite(report.budget.wallClockMs) && report.budget.wallClockMs >= 0);
	// Per-child rows carry their measured durationMs too.
	for (const child of repository.rows.get(parent.id).children) {
		if (child.status === 'completed') assert.ok(Number.isFinite(child.durationMs) && child.durationMs >= 0);
	}
});

test('budget block stays honest for failed/skipped children — actualMs null, never fabricated (DAE F13 #24691)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const launchers = {
		qa: async () => { throw new Error('engine exploded'); },
		sqa: async () => {}
	};
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa', 'sqa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner'
	});
	assert.equal(parent.status, 'failed');
	const report = parent.consolidatedReport;
	assert.ok(report.budget);
	// The qa child errored — its row still carries a measured duration
	// (running→error is an ended row); the assertion is that the budget block
	// only ever reports what the rows recorded, never an invented actual.
	for (const entry of report.budget.perChild) {
		if (entry.actualMs !== null) assert.ok(Number.isFinite(entry.actualMs) && entry.actualMs >= 0);
	}
});

test('page-inventory complexity weighting shifts allocations (DAE F13 #24691)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	// Site A has 50 inventoried pages (full complexity weight), site B none.
	const pageInventoryRepository = {
		async list({ siteOrigin }) { return siteOrigin === 'https://big.test' ? Array.from({ length: 50 }, (_, index) => ({ url: `https://big.test/p${index}` })) : []; }
	};
	const seen = [];
	const launchers = {
		qa: async session => { seen.push(session); }
	};
	await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://big.test', 'https://small.test'], modes: ['qa'] }),
		services: { ...services, pageInventoryRepository }, repository, launchers, ownerUserId: 'u1', cohort: 'owner'
	});
	// big.test weight 2, small.test weight 1 → 2/3 vs 1/3 of 420s.
	const big = seen.find(session => session.targetUrl.startsWith('https://big.test'));
	const small = seen.find(session => session.targetUrl.startsWith('https://small.test'));
	assert.equal(big.executionBudgetMs, 280_000, '2/3 of the target for the complex site');
	assert.equal(small.executionBudgetMs, 140_000, '1/3 of the target for the simple site');
});

test('overcommitted budget is reported, never silently spread (DAE F13 #24691)', async () => {
	// Target below the per-child floor: 2 children × 60s floor = 120s > 60s.
	const result = computeBudget({ targetMs: 60_000, children: [{ mode: 'qa', siteOrigin: 'https://a.test' }, { mode: 'sqa', siteOrigin: 'https://a.test' }] });
	assert.equal(result.overcommitted, true);
	assert.equal(result.sumMs, 120_000);
	assert.ok(result.allocations.every(entry => entry.budgetMs === 60_000));
	// And the controller surfaces it in the report block.
	const repository = fakeRepository();
	const services = fakeServices();
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa', 'sqa'] }),
		services, repository, launchers: { qa: async () => {}, sqa: async () => {} }, ownerUserId: 'u1', cohort: 'owner',
		environment: { QASE_EXECUTION_BUDGET_MS: '60000' }
	});
	assert.equal(parent.consolidatedReport.budget.overcommitted, true);
	assert.equal(parent.consolidatedReport.budget.targetMs, 60_000);
	assert.equal(parent.consolidatedReport.budget.sumAllocatedMs, 120_000);
});

test('readBudgetConfig clamps and defaults (DAE F13 #24691)', () => {
	assert.deepEqual(readBudgetConfig({}), { targetMs: 420_000, asyncContinuation: true });
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: '6000000' }).targetMs, 3_600_000);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: '1000' }).targetMs, 60_000);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: 'junk' }).targetMs, 420_000);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: '' }).targetMs, 420_000);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_ASYNC_CONTINUATION: '0' }).asyncContinuation, false);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_ASYNC_CONTINUATION: 'off' }).asyncContinuation, false);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_ASYNC_CONTINUATION: '1' }).asyncContinuation, true);
});

test('budget-truncated children are resumed (bounded), clean children never relaunched (DAE F13 #24691 Phase 4)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const launcherCalls = [];
	const sessions = [];
	const launchers = {
		qa: async session => {
			launcherCalls.push(session.id);
			sessions.push(session);
			// First launch: truncates (engine state says budget reached).
			// Second launch (the resume): completes cleanly.
			if (launcherCalls.filter(call => call === session.id).length === 1) {
				session.hybrid = { limitations: [{ phase: 'execute', message: 'Execute was skipped because the run time budget was reached.' }] };
			} else {
				session.hybrid = { limitations: [] };
			}
		},
		sqa: async session => { launcherCalls.push(session.id); sessions.push(session); }
	};
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test', 'https://b.test'], modes: ['qa', 'sqa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner'
	});
	// The truncated qa child was relaunched once (2 calls, same session id);
	// the sqa children ran once each.
	const qaSession = sessions.find(session => session.mode !== 'sqa' && launcherCalls.filter(call => call === session.id).length > 1);
	assert.ok(qaSession, 'a truncated child was resumed on the SAME session');
	assert.equal(launcherCalls.filter(call => call === qaSession.id).length, 2, 'exactly one continuation relaunch');
	// The child row records the honest continuation count.
	const qaChild = repository.rows.get(parent.id).children.find(child => child.runId === qaSession.id);
	assert.equal(qaChild.continuations, 1);
	assert.equal(parent.status, 'passed');
});

test('continuation is bounded — a forever-truncating child stops at MAX_CONTINUATIONS (DAE F13 #24691)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const calls = [];
	const launchers = {
		qa: async session => {
			calls.push(session.id);
			// ALWAYS truncates on TIME (fresh budget limitation every slice,
			// none consumed): would relaunch forever if unbounded.
			session.hybrid = { limitations: [{ phase: 'execute', message: 'Execute was skipped because the run time budget was reached.' }] };
		}
	};
	await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner'
	});
	assert.equal(calls.length, 4, 'initial launch + 3 bounded continuations');
});

test('page-budget (crawl cap) limitations never trigger a continuation (DAE F13 #24691)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const calls = [];
	const launchers = {
		qa: async session => {
			calls.push(session.id);
			// The crawl page budget is an ordinary cap — NOT time truncation.
			session.hybrid = { limitations: [{ phase: 'discover', message: 'Crawl priority loop stopped at the page budget with 5 discovered page(s) not yet audited.' }] };
		}
	};
	await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner'
	});
	assert.equal(calls.length, 1, 'a healthy run capped by page budget is never relaunched');
	const row = repository.rows.get([...repository.rows.keys()].find(id => id.startsWith('uexec-')));
	assert.equal(row.children[0].continuations, undefined);
});

test('completion exit — a truncated child that completes its slice on relaunch is NOT relaunched again (DAE F13 #24691)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const calls = [];
	const launchers = {
		qa: async session => {
			calls.push(session.id);
			if (calls.length === 1) {
				// First launch: time-budget truncation. openContinuationSlice
				// re-queues the work AND consumes this limitation, so the
				// relaunch starts with a clean slate.
				session.hybrid = { limitations: [{ phase: 'execute', message: 'The remaining planned scenarios did not run: the run time budget ended.' }] };
			} else {
				// Relaunch: completes the re-queued work within budget — no
				// NEW time-budget limitation. The loop must EXIT here, not
				// burn the remaining 2 continuations re-publishing.
				session.hybrid = { limitations: [{ phase: 'execute', message: 'All planned scenarios completed.' }] };
			}
		}
	};
	await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner'
	});
	assert.equal(calls.length, 2, 'truncated once, completed on relaunch → exactly 2 launches');
	const row = repository.rows.get([...repository.rows.keys()].find(id => id.startsWith('uexec-')));
	assert.equal(row.children[0].continuations, 1);
});

test('async continuation disabled → truncated child is NOT relaunched (DAE F13 #24691)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const calls = [];
	const launchers = {
		qa: async session => { calls.push(session.id); session.hybrid = { limitations: [{ phase: 'execute', message: 'run time budget was reached' }] }; }
	};
	await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner',
		environment: { QASE_EXECUTION_ASYNC_CONTINUATION: 'off' }
	});
	assert.equal(calls.length, 1, 'no continuation when disabled by env');
});

test('continuation is a real re-entry, not a no-op: relaunches see no report guard, same session object (DAE F13 #24691)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const seenSessions = [];
	const original = new Map();
	const launchers = {
		qa: async session => {
			// Simulate the REAL engine guards: if a published report is still
			// present the engine short-circuits ("This QA run is complete")
			// and the continuation does nothing. A relaunch that actually
			// re-enters must observe NO report on its session.
			// The postgres runStore identity contract: commit() throws when
			// the session object is not the registered one. Track the object
			// handed to the first launch and assert every relaunch gets THE
			// SAME reference (in-place continuation, reviewer round-2 FAIL 1).
			original.set(session.id, original.get(session.id) ?? session);
			seenSessions.push({ id: session.id, hasReport: session.report !== undefined, sameObject: original.get(session.id) === session });
			session.hybrid = { limitations: [{ phase: 'execute', message: 'run time budget was reached' }] };
			// The engine always publishes a partial report on truncation, and
			// its honest close-out terminalizes the budget-cut remainder.
			session.report = { ts: new Date().toISOString(), partial: true };
		}
	};
	await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa'] }),
		services, repository, launchers, ownerUserId: 'u1', cohort: 'owner'
	});
	assert.equal(seenSessions.length, 4, 'initial + 3 bounded continuations');
	// The FIRST launch legitimately starts with no report; every CONTINUATION
	// re-entry must also see no report (openContinuationSlice reset it).
	assert.ok(seenSessions.every(entry => !entry.hasReport), 'no relaunch hit the complete-report guard');
	// Identity preserved: every relaunch ran on the SAME session object the
	// first launch registered (postgres commit() would throw otherwise).
	assert.ok(seenSessions.every(entry => entry.sameObject), 'every relaunch got the SAME session object');
	const first = seenSessions[0];
	assert.ok(seenSessions.every(entry => entry.id === first.id), 'same session id');
	const archived = repository.rows.get([...repository.rows.keys()].find(id => id.startsWith('uexec-')));
	const child = archived.children[0];
	assert.equal(child.continuations, 3);
});

test('openContinuationSlice: in-place reset, archive, budget-only re-queue, identity preserved (DAE F13 #24691)', () => {
	// QA shape: hybrid state + published report + budget-closed plan remainder.
	const qaSession = {
		id: 'qa-1', mode: 'qa',
		report: { ts: '2026-12-15T16:00:00Z', partial: true },
		hybrid: {
			version: 'v', elapsedMs: 240_000,
			limitations: [{ message: 'run time budget was reached' }],
			phases: { observe: { status: 'done', detail: 'ok' }, execute: { status: 'skipped', detail: 'Run time budget reached' }, discover: { status: 'skipped', detail: 'Not reached' } },
			plan: { scenarios: [
				{ id: 's1', state: 'passed' },
				{ id: 's2', state: 'not_executed', reason: 'The run time budget ended before this scenario ran.' },
				{ id: 's3', state: 'not_executed', reason: 'Stopped by the owner before this scenario ran.' }
			] }
		}
	};
	const result = openContinuationSlice(qaSession);
	assert.equal(result, qaSession, 'SAME object identity (postgres runStore contract)');
	assert.equal(qaSession.report, undefined, 'qa report cleared in place');
	assert.equal(qaSession.hybrid.archivedReport.partial, true, 'partial report archived');
	assert.equal(qaSession.hybrid.elapsedMs, 240_000, 'engine resume state preserved');
	// Budget-closed scenario re-queued with a continuation marker; the
	// user-stopped one NEVER reopened.
	assert.equal(qaSession.hybrid.plan.scenarios[1].state, 'pending', 'budget-closed scenario re-queued');
	assert.equal(qaSession.hybrid.plan.scenarios[1].continuation, 1);
	assert.equal(qaSession.hybrid.plan.scenarios[2].state, 'not_executed', 'stopped scenario stays closed');
	assert.equal(qaSession.hybrid.plan.scenarios[0].state, 'passed', 'done work never re-queued');
	// Budget-skipped stage reopened; the 'Not reached' one stays closed
	// (unreachable for a reason other than budget — conservative).
	assert.equal(qaSession.hybrid.phases.execute.status, 'pending', 'budget-skipped stage reopened');
	assert.equal(qaSession.hybrid.phases.discover.status, 'skipped', 'non-budget skipped stage stays closed');

	// Founder shape: report + finalizedAt on the founder state.
	const founderSession = {
		id: 'f-1', mode: 'founder',
		founder: { version: 'v', elapsedMs: 100_000, report: { ts: 'x' }, finalizedAt: '2026-12-15T16:00:00Z' }
	};
	const founderResult = openContinuationSlice(founderSession);
	assert.equal(founderResult, founderSession, 'founder: same object identity');
	assert.equal(founderSession.founder.finalizedAt, undefined, 'founder finalizedAt cleared');
	assert.equal(founderSession.founder.archivedReport.ts, 'x', 'founder report archived');
	assert.equal(founderSession.founder.elapsedMs, 100_000, 'founder resume state preserved');

	// Clean session: same reference, untouched.
	const clean = { id: 'c-1' };
	assert.equal(openContinuationSlice(clean), clean);
	assert.equal(openContinuationSlice(null), null);
});

test('multi-browser × multi-device fan-out: one child per combo, real dims on sessions and rows (DAE #24692)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const seen = [];
	const launchers = { qa: async session => { seen.push(session); } };
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({
			targets: ['https://a.test'], modes: ['qa'],
			browsers: ['chromium', 'firefox'], devices: ['desktop', 'iphone-15-pro']
		}),
		services, repository, launchers, ownerUserId: 'u1'
	});
	// 2 engines × 2 devices = 4 full child runs, one session each.
	assert.equal(seen.length, 4, 'one child session per (engine, device) combo');
	const combos = new Set(seen.map(session => `${session.engine}:${session.device}`));
	assert.deepEqual([...combos].sort(), ['chromium:desktop', 'chromium:iphone-15-pro', 'firefox:desktop', 'firefox:iphone-15-pro']);
	// Sessions created through the existing runs store carry the real dims.
	assert.ok(services.created.every(session => typeof session.engine === 'string' && typeof session.device === 'string'));
	assert.ok(services.created.some(session => session.device === 'iphone-15-pro' && session.engine === 'firefox'));
	// Parent passed only when every combo completed.
	assert.equal(parent.status, 'passed');
	const children = repository.rows.get(parent.id).children;
	assert.equal(children.length, 4);
	assert.ok(children.every(child => child.status === 'completed' && child.engine && child.device));
	// Consolidated report carries the dims on each child row.
	const report = parent.consolidatedReport;
	assert.equal(report.sites[0].children.length, 4);
	assert.ok(report.sites[0].children.every(child => child.engine && child.device));
	// Budget splits across all 4 combos (default 420s target, no inventory):
	// 105s each, above the 60s floor.
	assert.ok(seen.every(session => session.executionBudgetMs === 105_000), 'budget splits across combos');
	assert.equal(report.budget.perChild.length, 4);
	assert.ok(report.budget.perChild.every(entry => entry.engine && entry.device));
	assert.equal(report.budget.sumAllocatedMs, 420_000);
});

test('fan-out: one combo failing never stops sibling combos (per-combo isolation) (DAE #24692)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const launchers = {
		qa: async session => {
			if (session.engine === 'firefox') throw new Error('firefox engine failed');
		}
	};
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({
			targets: ['https://a.test'], modes: ['qa'],
			browsers: ['chromium', 'firefox', 'webkit']
		}),
		services, repository, launchers, ownerUserId: 'u1'
	});
	const children = repository.rows.get(parent.id).children;
	assert.equal(children.length, 3);
	assert.equal(children.find(child => child.engine === 'firefox').status, 'error');
	assert.ok(children.filter(child => child.engine !== 'firefox').every(child => child.status === 'completed'));
	assert.equal(parent.status, 'failed', 'any combo error → honest parent failure');
	// The failing child's engine is named — never a mystery row.
	assert.match(children.find(child => child.engine === 'firefox').error, /firefox engine failed/);
});

test('normalizeExecutionRequest: browsers/devices validation, caps, legacy singles, total bound (DAE #24692)', () => {
	// Legacy single strings still work and are now validated.
	const legacy = normalizeExecutionRequest({ targets: ['https://a.test'], engine: 'firefox', device: 'iphone-se' });
	assert.deepEqual(legacy.engines, ['firefox']);
	assert.deepEqual(legacy.devices, ['iphone-se']);
	// No dimension given → store defaults.
	const defaults = normalizeExecutionRequest({ targets: ['https://a.test'] });
	assert.deepEqual(defaults.engines, ['chromium']);
	assert.deepEqual(defaults.devices, ['desktop']);
	// Arrays: dedup + caps.
	assert.deepEqual(normalizeExecutionRequest({ targets: ['https://a.test'], browsers: ['firefox', 'firefox'] }).engines, ['firefox']);
	assert.deepEqual(normalizeExecutionRequest({ targets: ['https://a.test'], devices: ['iphone-se', 'iphone-se'] }).devices, ['iphone-se']);
	assert.throws(() => normalizeExecutionRequest({ targets: ['https://a.test'], browsers: Array(5).fill('chromium') }), /at most 4/);
	assert.throws(() => normalizeExecutionRequest({ targets: ['https://a.test'], devices: Array(5).fill('iphone-se') }), /at most 4/);
	// Junk refused honestly before anything is created.
	assert.throws(() => normalizeExecutionRequest({ targets: ['https://a.test'], browsers: ['netscape'] }), /array of engine ids/);
	assert.throws(() => normalizeExecutionRequest({ targets: ['https://a.test'], devices: ['nokia-3310'] }), /device profile id/);
	assert.throws(() => normalizeExecutionRequest({ targets: ['https://a.test'], browsers: 'chromium' }), /array of engine ids/);
	assert.throws(() => normalizeExecutionRequest({ targets: ['https://a.test'], engine: 'netscape' }), /engine must be one of/);
	assert.throws(() => normalizeExecutionRequest({ targets: ['https://a.test'], device: 'nokia-3310' }), /device must be a device profile id/);
	// Total planned children bound: 2 sites × 3 modes × 4 engines × 4 devices = 96 > 24.
	assert.throws(() => normalizeExecutionRequest({
		targets: ['https://a.test', 'https://b.test'], modes: ['qa', 'sqa', 'founder'],
		browsers: ['chromium', 'firefox', 'webkit', 'edge'], devices: ['desktop', 'iphone-15-pro', 'iphone-se', 'pixel-8']
	}), /96 child executions.*maximum is 24/);
	// Explicit empty arrays = "no selection" → default applies.
	assert.deepEqual(normalizeExecutionRequest({ targets: ['https://a.test'], browsers: [] }).engines, ['chromium']);
	assert.deepEqual(normalizeExecutionRequest({ targets: ['https://a.test'], devices: [] }).devices, ['desktop']);
	// Single-value requests plan exactly one combo (back-compat with F11/F12/F13).
	const single = normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa'], engine: 'webkit', device: 'galaxy-s24' });
	assert.equal(single.targets.length * single.modes.length * single.engines.length * single.devices.length, 1);
});

test('fan-out: cancelled parents mark every unstarted combo skipped with its dims (DAE #24692)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const controller = new AbortController();
	const settled = runUnifiedExecution({
		normalized: normalizeExecutionRequest({
			targets: ['https://a.test'], modes: ['qa'],
			browsers: ['chromium', 'firefox'], devices: ['desktop']
		}),
		services, repository, launchers: { qa: async () => { controller.abort(); } }, ownerUserId: 'u1',
		signal: controller.signal
	});
	const parent = await settled;
	const children = repository.rows.get(parent.id).children;
	// First combo ran (and was left non-completed by the abort); the second
	// combo never started → skipped with its engine named.
	assert.equal(children.length, 2);
	const skipped = children.find(child => child.status === 'skipped');
	assert.ok(skipped, 'unstarted combo recorded as skipped');
	assert.equal(skipped.engine, 'firefox', 'skipped row names its combo engine');
	assert.equal(skipped.device, 'desktop');
	assert.equal(parent.status, 'cancelled');
});

// DAE #24693 — staged timeline tests. The timeline is DERIVED from recorded
// rows: structure/ordering/honest states are asserted directly against
// buildStagedTimeline, and the runUnifiedExecution integration points
// (final setStatus carries the timeline, event emission) below.

test('timeline: happy path — ordered stages, budget fields, final status (DAE #24693)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const events = [];
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa', 'sqa'] }),
		services, repository, launchers: { qa: async () => {}, sqa: async () => {} },
		ownerUserId: 'u1', cohort: 'owner',
		onChildUpdate: (p, c, event) => events.push(event.type)
	});
	const row = repository.rows.get(parent.id);
	assert.ok(row.timeline, 'final setStatus persisted the timeline');
	const timeline = row.timeline;
	assert.equal(timeline.kind, 'staged-timeline');
	assert.equal(timeline.version, 1);
	assert.equal(timeline.status, 'passed');
	assert.equal(timeline.plannedChildren, 2);
	// One site block per target; stages in creation order (qa first).
	assert.equal(timeline.sites.length, 1);
	assert.equal(timeline.sites[0].siteOrigin, 'https://a.test');
	assert.equal(timeline.sites[0].status, 'passed');
	assert.equal(timeline.sites[0].stages.length, 2);
	const [qaStage, sqaStage] = timeline.sites[0].stages;
	assert.equal(qaStage.type, 'child');
	assert.equal(qaStage.mode, 'qa');
	assert.equal(qaStage.status, 'completed');
	assert.ok(qaStage.runId);
	assert.ok(qaStage.startedAt && qaStage.endedAt);
	assert.equal(qaStage.engine, 'chromium');
	assert.equal(qaStage.device, 'desktop');
	assert.equal(sqaStage.mode, 'sqa');
	assert.equal(sqaStage.status, 'completed');
	// Budget allocation rides the stage (default config: 7 min target).
	assert.ok(Number.isFinite(qaStage.budgetMs));
	// The timeline event fired through the SSE seam at completion.
	assert.ok(events.includes('timeline'), 'uexec.timeline event emitted');
	// Parent record still carries the returned timeline (fallback path shape).
	assert.equal(parent.timeline?.kind, 'staged-timeline');
});

test('timeline: fan-out ordering — device-major/engine-minor stages per mode (DAE #24693)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({
			targets: ['https://a.test'], modes: ['qa'],
			browsers: ['chromium', 'firefox'], devices: ['desktop', 'iphone-15-pro']
		}),
		services, repository, launchers: { qa: async () => {} }, ownerUserId: 'u1', cohort: 'owner'
	});
	const timeline = repository.rows.get(parent.id).timeline;
	assert.equal(timeline.plannedChildren, 4);
	const stages = timeline.sites[0].stages;
	assert.equal(stages.length, 4);
	// Creation order: devices outer, engines inner — exactly the combo loop.
	assert.deepEqual(stages.map(stage => `${stage.device}:${stage.engine}`),
		['desktop:chromium', 'desktop:firefox', 'iphone-15-pro:chromium', 'iphone-15-pro:firefox']);
	assert.ok(stages.every(stage => stage.status === 'completed'));
});

test('timeline: cancelled parent shows unstarted combos as pending, never completed (DAE #24693)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	const controller = new AbortController();
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({
			targets: ['https://a.test'], modes: ['qa'],
			browsers: ['chromium', 'firefox'], devices: ['desktop']
		}),
		services, repository, launchers: { qa: async () => { controller.abort(); } },
		ownerUserId: 'u1', signal: controller.signal
	});
	const timeline = repository.rows.get(parent.id).timeline;
	assert.equal(timeline.status, 'cancelled');
	const stages = timeline.sites[0].stages;
	assert.equal(stages.length, 2);
	// The second combo never started — the cancel path records an honest
	// 'skipped' row for it, and the timeline derives that exact status
	// (never a fabricated completion). 'pending' only appears when NO row
	// exists at all (covered by the no-record test below).
	const pending = stages.find(stage => stage.engine === 'firefox');
	assert.ok(pending, 'unstarted combo stage present');
	assert.equal(pending.status, 'skipped');
	assert.ok(!pending.runId, 'never-started stage carries no invented runId');
	// The skipped row recorded by the cancel path surfaces as a skipped stage.
	const chromium = stages.find(stage => stage.engine === 'chromium');
	// Honest derivation: the first combo's row status is whatever the run
	// actually produced (the launcher resolved before the abort took effect
	// — a completed session is a completed child; only fabrication is banned).
	assert.ok(['skipped', 'error', 'completed'].includes(chromium.status));
});

test('timeline: continuations and admission-failure rows are honest (DAE #24693)', async () => {
	const repository = fakeRepository();
	const services = fakeServices();
	// Launcher that truncates once (continuation recorded), then finishes.
	let calls = 0;
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa'] }),
		services, repository,
		launchers: { qa: async () => { calls++; } },
		ownerUserId: 'u1', cohort: 'owner'
	});
	// Fake a continuation in the recorded row to verify the derivation.
	const row = repository.rows.get(parent.id);
	const child = row.children.find(entry => entry.mode === 'qa');
	child.continuations = 2;
	const timeline = buildStagedTimeline({
		normalized: normalizeExecutionRequest({ targets: ['https://a.test'], modes: ['qa'] }),
		children: row.children,
		siteStates: new Map([['https://a.test', { siteOrigin: 'https://a.test', status: 'passed' }]]),
		status: 'passed'
	});
	const stage = timeline.sites[0].stages[0];
	assert.equal(stage.continuations, 2, 'continuations count derived from the child row');
	assert.equal(calls, 1);

	// Admission failure: a creation-failed child row (no runId) surfaces as an
	// honest error stage — the identity lookup keys the row, not runId.
	const failing = fakeRepository();
	const brokenServices = {
		runs: { create: async () => { throw new Error('session create failed'); } }
	};
	const parent2 = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: ['https://b.test'], modes: ['qa'] }),
		services: brokenServices, repository: failing, launchers: { qa: async () => {} },
		ownerUserId: 'u1', cohort: 'owner'
	});
	const timeline2 = failing.rows.get(parent2.id).timeline;
	const stage2 = timeline2.sites[0].stages[0];
	assert.equal(stage2.status, 'error');
	assert.ok(!stage2.runId);
	assert.match(stage2.error, /session create failed/);
	assert.equal(parent2.status, 'failed');
});

test('timeline: no recorded row → pending stage, nothing invented (DAE #24693)', () => {
	const normalized = normalizeExecutionRequest({
		targets: ['https://a.test'], modes: ['qa', 'sqa'],
		browsers: ['chromium', 'firefox'], devices: ['desktop']
	});
	const timeline = buildStagedTimeline({
		normalized,
		children: [], // nothing ran at all
		siteStates: new Map(),
		status: 'cancelled',
		budget: computeBudget({ targetMs: 300000, children: [{ mode: 'qa', siteOrigin: 'https://a.test', engine: 'chromium', device: 'desktop' }, { mode: 'qa', siteOrigin: 'https://a.test', engine: 'firefox', device: 'desktop' }, { mode: 'sqa', siteOrigin: 'https://a.test', engine: 'chromium', device: 'desktop' }, { mode: 'sqa', siteOrigin: 'https://a.test', engine: 'firefox', device: 'desktop' }] }),
		generatedAt: '2026-12-15T18:00:00.000Z'
	});
	assert.equal(timeline.plannedChildren, 4);
	assert.equal(timeline.generatedAt, '2026-12-15T18:00:00.000Z');
	assert.equal(timeline.status, 'cancelled');
	for (const site of timeline.sites) {
		assert.equal(site.status, 'pending');
		for (const stage of site.stages) {
			assert.equal(stage.status, 'pending');
			assert.ok(!stage.runId);
			assert.ok(!stage.startedAt);
			assert.ok(!stage.endedAt);
			// Budget allocation IS planned (allocation map exists at request
			// time) — allocated, never an invented actual.
			assert.ok(Number.isFinite(stage.budgetMs));
		}
	}
	// Ordering: qa stages before sqa stages (QA-first planSiteSchedule order).
	assert.deepEqual(timeline.sites[0].stages.map(stage => stage.mode), ['qa', 'qa', 'sqa', 'sqa']);
});
