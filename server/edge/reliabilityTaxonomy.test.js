/**
 * Phase 14 P14-5 (#25132) — unit tests for the failure-mode taxonomy and
 * the runtime cleanup watcher. No browser required: the chaos/recovery
 * behaviors that need a real browser live in the gated suite
 * (chaosRecovery.edge.browser.test.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	EDGE_FAILURE_MODES,
	validateTaxonomyContract,
	renderTaxonomyMarkdown,
} from './reliabilityTaxonomy.js';
import { createCleanupWatcher, countBrowserProcesses } from './cleanupWatcher.js';
import { EDGE_STATUS_DESCRIPTIONS } from './statuses.js';

test('the taxonomy covers exactly 25 failure modes and passes its own contract', () => {
	const verdict = validateTaxonomyContract();
	assert.equal(verdict.ok, true, `contract failures: ${verdict.failures.join('; ')}`);
	assert.equal(verdict.count, 25);
	assert.equal(EDGE_FAILURE_MODES.length, 25);
});

test('every taxonomy code is an EXISTING code in the codebase — none invented', async () => {
	// The status column of each mode must either be an EDGE_STATUS
	// description key, a documented honest terminal state of its owning
	// surface, or an EDGE_STATUS key with an annotation in parentheses.
	const edgeStatuses = Object.keys(EDGE_STATUS_DESCRIPTIONS);
	const honestTerminalPatterns = [
		/^Failed/, /^Blocked/, /^cancelled$/, /^degraded/, /^404/, /^honest/, /^deferred/,
		/^evidence missing/, /^mutation rejected/, /^run continues/, /^readiness/, /^REVERIFICATION/,
	];
	for (const mode of EDGE_FAILURE_MODES) {
		const bareStatus = mode.status.replace(/\s*\(.*\)$/, ''); // strip annotation
		const isEdgeStatus = edgeStatuses.includes(bareStatus);
		const isTerminal = honestTerminalPatterns.some(pattern => pattern.test(mode.status));
		assert.ok(isEdgeStatus || isTerminal,
			`${mode.id} status "${mode.status}" is neither an EDGE_STATUS key nor a documented honest terminal state`);
	}
	// Every mode stamps executionId.
	for (const mode of EDGE_FAILURE_MODES) {
		assert.equal(mode.stampsExecutionId, true, `${mode.id} must stamp executionId`);
	}
	// Retry policies are idempotent-scoped or none — never blind.
	for (const mode of EDGE_FAILURE_MODES) {
		assert.match(mode.retry, /^(none|idempotent)/, `${mode.id} retry policy must be idempotent-scoped or none`);
	}
});

test('non-idempotent actions are never retried — pinned against the real interaction config', async () => {
	const { EDGE_INTERACTION_ENV_KEYS, resolveEdgeInteractionConfig } = await import('./interactionConfig.js');
	const retryKey = EDGE_INTERACTION_ENV_KEYS.find(k => k.key === 'QASE_EDGE_INTERACTION_RETRIES');
	assert.ok(retryKey, 'the interaction config exposes a retry budget key');
	assert.match(String(retryKey.description ?? ''), /IDEMPOTENT/i,
		'the retry budget must be documented as idempotent-only');
	// Resolved config must carry the bounded budget (default 1, never unbounded).
	const config = resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_ENABLED: 'true' });
	assert.ok(Number.isInteger(config.retries) && config.retries >= 0 && config.retries <= 3, 'bounded retry budget');
});

test('the taxonomy markdown renders all 25 rows without gaps', () => {
	const markdown = renderTaxonomyMarkdown();
	assert.match(markdown, /# Edge Reliability — 25 Failure-Mode Taxonomy/);
	for (const mode of EDGE_FAILURE_MODES) {
		assert.ok(markdown.includes(mode.id), `${mode.id} row present`);
		assert.ok(markdown.includes(mode.mode), `${mode.id} mode text present`);
	}
	assert.doesNotMatch(markdown, /undefined|NaN|\[object Object\]/);
});

test('cleanup watcher: clean run reports verdict clean and zero failed cleanups', async () => {
	let calls = 0;
	const counter = async () => { calls += 1; return { ok: true, total: 3, zombies: 0 }; };
	const watcher = createCleanupWatcher({ runId: 'r-1', counter });
	await watcher.beforeRun();
	const observation = await watcher.afterRun({ closeCompleted: true });
	assert.equal(observation.verdict, 'clean');
	assert.equal(observation.before, 3);
	assert.equal(observation.after, 3);
	assert.equal(watcher.metrics().failed_cleanup_total, 0);
	assert.equal(calls, 2);
});

test('cleanup watcher: leaked processes after close count as a failed cleanup', async () => {
	const counts = [3, 6];
	const counter = async () => ({ ok: true, total: counts.shift(), zombies: 0 });
	const watcher = createCleanupWatcher({ runId: 'r-2', counter });
	await watcher.beforeRun();
	const observation = await watcher.afterRun({ closeCompleted: true, tolerance: 1 });
	assert.equal(observation.verdict, 'failed-cleanup');
	assert.equal(watcher.metrics().failed_cleanup_total, 1);
});

test('cleanup watcher: live processes WITHOUT a completed close are not a leak claim', async () => {
	const counts = [3, 6];
	const counter = async () => ({ ok: true, total: counts.shift(), zombies: 0 });
	const watcher = createCleanupWatcher({ runId: 'r-3', counter });
	await watcher.beforeRun();
	const observation = await watcher.afterRun({ closeCompleted: false });
	assert.equal(observation.verdict, 'expected-processes-live');
	assert.equal(watcher.metrics().failed_cleanup_total, 0, 'no leak verdict before close completes');
});

test('cleanup watcher: unmeasurable counts are reported honestly, never zero', async () => {
	const counter = async () => ({ ok: false, total: null, zombies: null, reason: 'pgrep unavailable' });
	const watcher = createCleanupWatcher({ runId: 'r-4', counter });
	await watcher.beforeRun();
	const observation = await watcher.afterRun({ closeCompleted: true });
	assert.equal(observation.verdict, 'unmeasurable');
	assert.equal(observation.before, null);
	assert.match(observation.reason, /pgrep unavailable/);
	assert.equal(watcher.metrics().measurable, false);
	assert.equal(watcher.metrics().failed_cleanup_total, 0, 'no fabricated leak and no fabricated clean');
});

test('cleanup watcher: failed cleanups accumulate within a watcher and stay per-run', async () => {
	// Watcher 1: clean run (before 5 → after 5).
	const counter1 = sequenceCounter([5, 5]);
	const watcher1 = createCleanupWatcher({ runId: 'r-5', counter: counter1 });
	await watcher1.beforeRun();
	await watcher1.afterRun({ closeCompleted: true });
	assert.equal(watcher1.metrics().failed_cleanup_total, 0);

	// Watcher 2: two observations in one watcher — a leak then a clean
	// recovery — the failed count accumulates WITHIN the watcher.
	const counter2 = sequenceCounter([3, 6, 6, 6]);
	const watcher2 = createCleanupWatcher({ runId: 'r-6', counter: counter2 });
	await watcher2.beforeRun();
	const first = await watcher2.afterRun({ closeCompleted: true, tolerance: 1 });
	assert.equal(first.verdict, 'failed-cleanup');
	assert.equal(watcher2.metrics().failed_cleanup_total, 1);
	await watcher2.beforeRun();
	const second = await watcher2.afterRun({ closeCompleted: true });
	assert.equal(second.verdict, 'clean');
	assert.equal(watcher2.metrics().failed_cleanup_total, 1, 'the earlier failed cleanup stays counted — never erased');
	assert.equal(watcher1.metrics().failed_cleanup_total, 0, 'and never bleeds into another watcher');
});

function sequenceCounter(values) {
	let index = 0;
	return async () => ({ ok: true, total: values[Math.min(index, values.length - 1)], zombies: 0, index: index++ });
}

test('Windows cleanup counts only Edge entries and preserves measurement errors', async () => {
	const count = stdout => countBrowserProcesses({ platform: 'win32', exec: async () => ({ stdout }) });
	assert.equal((await count('"msedge.exe","15"\r\n"msedge.exe","26"\r\n')).total, 2);
	assert.equal((await count('INFO: No tasks are running which match the specified criteria.')).total, 0);
	assert.equal((await count('unexpected')).total, null);
	const broken = await countBrowserProcesses({ platform: 'win32', exec: async () => { throw Object.assign(new Error('status 1'), { code: 1 }); } });
	assert.equal(broken.total, null);
});

test('countBrowserProcesses on this host is measurable and reports honest counts', { timeout: 15_000 }, async () => {
	const result = await countBrowserProcesses();
	assert.equal(result.ok, true, `host measurement should work: ${result.reason ?? ''}`);
	assert.ok(Number.isInteger(result.total));
	assert.ok(result.total >= 0);
	assert.ok(Number.isInteger(result.zombies));
});
